# Fine Print Check

Chrome extension that checks terms of service / privacy policies against a fixed red-flag
checklist and gives a 0–100 score (higher = more predatory). Every flag shows the exact quoted
clause; flags whose quote can't be found in the document are dropped and not scored.

## Run it

1. Backend
   ```
   cd server
   # put GEMINI_API_KEY=... in server/.env (never in the extension)
   npm start                      # http://localhost:8787
   ```
2. Extension: open `chrome://extensions`, turn on Developer mode, click "Load unpacked",
   choose the `extension/` folder. Go to any terms page or signup page and click the icon.

## How it works

- `extension/popup.js`: on click (`activeTab`), reads the page text. If the page isn't a legal
  document, it follows the first "Terms"/"Privacy" link and fetches that.
- `server/server.mjs`: calls Gemini (model set by GEMINI_MODEL, default gemini-3.5-flash-lite, thinking LOW) with a JSON schema: one present/absent entry + quote
  per checklist item. It checks each quote against the text, then scores it.
- `server/flags.mjs`: the checklist and weights. The score is weighted points ÷ total.
- Cache: `server/cache.json`, keyed by URL + SHA-256 of the text. Same text = free, instant
  result. Changed text = re-analysis, and the popup says the terms changed.

## Later: comparison rankings (on hold)

Rank each company against others in its category instead of only a fixed 0–100 score
("worse than 70% of streaming services"). The model compares clauses pairwise, per flag,
and inserts each new company into the ranking with a binary search (like Beli).
Ratings come from an Elo-style model. Pre-analyze the top ~300 sites first, and check
the model against ~100 human-judged pairs. Suggested first test: ~30 streaming and
subscription sites.
