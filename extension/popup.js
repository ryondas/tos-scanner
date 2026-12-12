import { quickScan } from "./flags.js";

const SERVER = "http://localhost:8787"; // change to your deployed backend
const app = document.getElementById("app");

// ---- functions injected into the page (must be self-contained) ----

function extractPage() {
  const LEGAL_URL = /terms|tos\b|privacy|legal|conditions|agreement|eula|policy/i;
  const text = document.body ? document.body.innerText : "";
  const keywordHits = (text.match(/governing law|arbitration|limitation of liability|indemnif|hereby|personal (data|information)|third[- ]part/gi) || []).length;
  const looksLikeTerms = (LEGAL_URL.test(location.pathname) || LEGAL_URL.test(document.title)) ? keywordHits >= 2 : keywordHits >= 8;

  // Candidate links for when we're on a signup/checkout page instead.
  const links = [...document.querySelectorAll("a[href]")]
    .filter((a) => /terms|conditions|privacy|user agreement/i.test(a.innerText) && a.href.startsWith("http"))
    .map((a) => ({ href: a.href.split("#")[0], label: a.innerText.trim().slice(0, 60) }));
  // Prefer terms over privacy, dedupe.
  const seen = new Set();
  const termsLinks = links
    .sort((a, b) => (/privacy/i.test(a.label) ? 1 : 0) - (/privacy/i.test(b.label) ? 1 : 0))
    .filter((l) => !seen.has(l.href) && seen.add(l.href));

  return { url: location.href, title: document.title, text, looksLikeTerms, termsLinks };
}

async function fetchLinkedPage(href) {
  // Runs in the page, so same-origin terms pages fetch with no extra permissions.
  try {
    const res = await fetch(href, { credentials: "omit" });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const doc = new DOMParser().parseFromString(await res.text(), "text/html");
    doc.querySelectorAll("script, style, noscript, nav, header, footer").forEach((n) => n.remove());
    return { text: (doc.body?.innerText || doc.body?.textContent || "").trim() };
  } catch (e) {
    return { error: String(e) };
  }
}

function highlightInPage(snippet) {
  window.getSelection()?.removeAllRanges();
  const found = window.find(snippet, false, false, true);
  if (found) window.getSelection().getRangeAt(0).startContainer.parentElement?.scrollIntoView({ block: "center" });
  return found;
}

// ---- popup logic ----

const run = (tabId, func, args = []) =>
  chrome.scripting.executeScript({ target: { tabId }, func, args }).then((r) => r[0]?.result);

function setStatus(msg, cls = "muted") {
  app.innerHTML = "";
  const p = document.createElement("p");
  p.className = cls;
  p.textContent = msg;
  app.append(p);
}

async function main() {
  const timings = {};
  let t = performance.now();
  const lap = (name) => { const now = performance.now(); timings[name] = Math.round(now - t); t = now; };

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let page;
  try {
    page = await run(tab.id, extractPage);
  } catch {
    return setStatus("Can't read this page (browser pages and the Web Store are off limits).", "error");
  }
  lap("extractMs");

  let source = { url: page.url, text: page.text, onPage: true };
  if (!page.looksLikeTerms && page.termsLinks.length) {
    const link = page.termsLinks[0];
    setStatus(`Fetching “${link.label}”…`);
    const fetched = await run(tab.id, fetchLinkedPage, [link.href]);
    if (fetched?.text) source = { url: link.href, text: fetched.text, onPage: false };
    lap("fetchLinkMs");
  }

  // Instant preliminary result from keywords, shown while the model confirms.
  render({ ...quickScan(source.text), preliminary: true, isTermsDocument: true }, source, tab.id);
  lap("quickScanMs");

  let result;
  try {
    const res = await fetch(`${SERVER}/analyze`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: source.url, text: source.text, clientTimings: timings }),
    });
    result = await res.json();
    if (!res.ok) throw new Error(result.error || `Server error ${res.status}`);
  } catch (e) {
    return showError(e.message === "Failed to fetch" ? "Can't reach the analysis server." : e.message);
  }
  lap("roundTripMs");
  console.log("timings", { ...timings, server: result.timings, cached: result.cached });
  render(result, source, tab.id);
}

function showError(msg) {
  const status = document.getElementById("status");
  if (status) { status.className = "error"; status.textContent = msg; }
  else setStatus(msg, "error");
}

const color = (score) => score < 15 ? "var(--low)" : score < 35 ? "var(--some)" : score < 60 ? "var(--bad)" : "var(--pred)";

function el(tag, props = {}, ...children) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children);
  return n;
}

function render(r, source, tabId) {
  app.innerHTML = "";
  if (r.preliminary) app.append(el("p", { id: "status", className: "muted", textContent: "Quick keyword check. Confirming with AI…" }));
  if (!r.isTermsDocument) app.append(el("div", { className: "notice", textContent: "This doesn't look like a terms or privacy page, so the result may not mean much." }));
  if (r.changedSinceLastCheck) app.append(el("div", { className: "notice", textContent: "These terms changed since they were last checked." }));

  const dial = el("div", { className: "dial" + (r.preliminary ? " prelim" : ""), textContent: r.preliminary ? `~${r.score}` : r.score });
  dial.style.background = color(r.score);
  app.append(el("div", { className: "score" }, dial,
    el("div", {}, el("div", { className: "rating", textContent: r.preliminary ? `${r.rating} (preliminary)` : r.rating }),
      el("div", { className: "source", textContent: source.onPage ? "This page" : `From ${source.url}` }))));

  if (r.summary) app.append(el("p", { className: "summary", textContent: r.summary }));

  if (!r.flags.length) {
    if (!r.preliminary) app.append(el("p", { className: "none", textContent: "None of the red flags on our checklist were found." }));
    return;
  }
  for (const f of r.flags) {
    const quote = el("blockquote", { textContent: `“${f.quote}”`, title: source.onPage ? "Show on page" : "Open in terms page" });
    quote.addEventListener("click", () => jumpTo(f.quote, source, tabId));
    app.append(el("div", { className: "flag" + (r.preliminary ? " prelim" : "") },
      el("h3", { textContent: r.preliminary ? `Possible: ${f.label}` : f.label }),
      el("p", { textContent: f.plain }),
      quote));
  }
}

function jumpTo(quote, source, tabId) {
  // Search for the opening words; whitespace in the quote may differ slightly from the page.
  const words = quote.split(/\s+/).slice(0, 8).join(" ");
  if (source.onPage) {
    run(tabId, highlightInPage, [words]);
  } else {
    chrome.tabs.create({ url: `${source.url}#:~:text=${encodeURIComponent(words)}` });
  }
}

main();
