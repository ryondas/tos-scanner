import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { GoogleGenAI, ApiError, FinishReason, ThinkingLevel } from "@google/genai";
import * as z from "zod";
import { FLAGS, computeScore } from "../extension/flags.js";

const PORT = Number(process.env.PORT || 8787);
const CACHE_FILE = new URL("./cache.json", import.meta.url);
const MAX_CHARS = 600_000; // ~150k tokens; anything longer is rejected, not truncated
const PROMPT_VERSION = "v2"; // bump when FLAGS or the prompt change, to invalidate the cache

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
// Checking a fixed checklist needs little reasoning; thinking is most of the latency.
const THINKING = process.env.GEMINI_THINKING || "LOW"; // LOW | MINIMAL (not on every model) | MEDIUM | HIGH
if (!process.env.GEMINI_API_KEY) { console.error("GEMINI_API_KEY is not set (put it in server/.env)"); process.exit(1); }
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// ---------- cache ----------
// results: text hash -> result (the same terms served at many URLs share one entry)
// urls:    url -> last hash seen there (to tell the user the terms changed)
let cache = { results: {}, urls: {} };
try { const c = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); if (c.results && c.urls) cache = c; } catch {}
const saveCache = () => fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 1));

// ---------- model call ----------
// Kept small on purpose: output length is the other big latency cost. The
// user-facing explanation for each flag is fixed text in flags.js.
const ResultSchema = z.object({
  is_terms_document: z.boolean(),
  flags: z.array(z.object({
    id: z.enum(FLAGS.map((f) => f.id)),
    quote: z.string(),
  })),
  summary: z.string(),
});

const SYSTEM = `You review terms of service and privacy policies for consumers.
You get the text of a web page.

is_terms_document: whether it is a terms of service, terms of use, privacy policy, or similar legal agreement.

flags: list ONLY the checklist items the document clearly contains. Omit items that are absent.
${FLAGS.map((f) => `- ${f.id}: ${f.description}`).join("\n")}
For each, quote the single most relevant sentence EXACTLY as written, character for character (no paraphrase, no ellipses, under 300 characters).

summary: one plain-English sentence, under 25 words, on the most important thing a user should know.`;

const RESPONSE_JSON_SCHEMA = z.toJSONSchema(ResultSchema);

function thinkingConfig() {
  if (THINKING === "DEFAULT") return {};
  if (THINKING === "OFF") return { thinkingConfig: { thinkingBudget: 0 } }; // older models (2.5) only
  return { thinkingConfig: { thinkingLevel: ThinkingLevel[THINKING] } };
}

async function analyze(text) {
  const response = await ai.models.generateContent({
    model: MODEL,
    contents: `<document>\n${text}\n</document>`,
    config: {
      systemInstruction: SYSTEM,
      responseMimeType: "application/json",
      responseJsonSchema: RESPONSE_JSON_SCHEMA,
      maxOutputTokens: 4000,
      ...thinkingConfig(),
    },
  });
  const finish = response.candidates?.[0]?.finishReason;
  if (finish === FinishReason.SAFETY || response.promptFeedback?.blockReason) throw new HttpError(422, "The model declined to analyze this page.");
  if (finish === FinishReason.MAX_TOKENS) throw new HttpError(502, "Analysis was incomplete; try again.");
  const parsed = ResultSchema.safeParse(safeJson(response.text));
  if (!parsed.success) throw new HttpError(502, "Analysis came back malformed; try again.");
  return parsed.data;
}

function safeJson(s) { try { return JSON.parse(s ?? ""); } catch { return null; } }

// Quotes are the guard against hallucination: drop any flag whose quote
// cannot be found in the document.
const norm = (s) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();

function buildResult(raw, text) {
  const doc = norm(text);
  const byId = new Map(raw.flags.map((f) => [f.id, f]));
  const present = new Set();
  const flags = [];
  for (const def of FLAGS) {
    const f = byId.get(def.id);
    if (!f?.quote) continue;
    if (!doc.includes(norm(f.quote))) continue; // unverifiable -> not shown, not scored
    present.add(def.id);
    flags.push({ id: def.id, label: def.label, weight: def.weight, quote: f.quote, plain: def.plain });
  }
  flags.sort((a, b) => b.weight - a.weight);
  return { ...computeScore(present), isTermsDocument: raw.is_terms_document, summary: raw.summary, flags };
}

// ---------- HTTP ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function send(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*", // tighten to your extension's chrome-extension:// origin before shipping
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "POST, OPTIONS",
  });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 5_000_000) throw new HttpError(413, "Too large"); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "Bad JSON"); }
}

http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (req.method === "GET" && req.url === "/") return send(res, 200, { status: "ok", message: "Server is running. Use the Chrome extension to analyze a page.", model: MODEL, thinking: THINKING });
    if (req.method !== "POST" || req.url !== "/analyze") throw new HttpError(404, "Not found");

    const t0 = performance.now();
    const { url, text, clientTimings } = await readJson(req);
    if (typeof url !== "string" || typeof text !== "string") throw new HttpError(400, "url and text are required");
    const clean = text.replace(/\s+\n/g, "\n").trim();
    if (clean.length < 500) throw new HttpError(422, "Not enough text on this page to analyze.");
    if (clean.length > MAX_CHARS) throw new HttpError(413, "This document is too long to analyze.");

    const key = url.split("#")[0];
    const hash = crypto.createHash("sha256").update(PROMPT_VERSION + clean).digest("hex");
    const prevHash = cache.urls[key];
    const changedSinceLastCheck = Boolean(prevHash && prevHash !== hash);

    let result = cache.results[hash];
    const cached = Boolean(result);
    let modelMs = 0;
    if (!result) {
      const m0 = performance.now();
      result = buildResult(await analyze(clean), clean);
      modelMs = performance.now() - m0;
      cache.results[hash] = result;
    }
    cache.urls[key] = hash;
    saveCache();

    const timings = { ...clientTimings, modelMs: Math.round(modelMs), serverMs: Math.round(performance.now() - t0) };
    console.log(`${cached ? "HIT " : "MISS"} ${key} chars=${clean.length} ${Object.entries(timings).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    send(res, 200, { ...result, cached, changedSinceLastCheck, timings });
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    if (err instanceof ApiError) {
      console.error(`Gemini API error ${err.status}: ${err.message}`);
      if (err.status === 429) return send(res, 429, { error: "Busy or over quota, try again shortly." });
      if (err.status === 400 || err.status === 401 || err.status === 403) return send(res, 500, { error: "Server's Gemini key or model setting is invalid." });
      return send(res, 502, { error: "Analysis service error." });
    }
    console.error(err); send(res, 500, { error: "Internal error" });
  }
}).listen(PORT, () => console.log(`ToS scanner server on http://localhost:${PORT}`));
