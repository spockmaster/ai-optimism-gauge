# AI Optimism Gauge (Chrome Extension — MV3)

A minimal, zero-npm, zero-build, zero-daemon Chrome Extension (Chrome 138+) that runs Chrome's built-in on-device **Gemini Nano** (`LanguageModel` API) inside the extension's background Service Worker to passively nudge you on ChatGPT, Claude, and Gemini when an AI reply oversells, hypes, or over-engineers.

Everything runs **100% locally in Chrome**—no API keys, no backend server, no external network calls.

- **Homepage:** https://ai-optimism-gauge.vercel.app/
- **Privacy Policy:** https://ai-optimism-gauge.vercel.app/privacy.html
- **Source Code:** https://github.com/spockmaster/ai-optimism-gauge

## Setup (Load Unpacked)

1. Clone or download the repository from `https://github.com/spockmaster/ai-optimism-gauge`.
2. Open `chrome://extensions` in desktop Chrome 138+.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the `extension/` folder.
5. Pin **AI Optimism Gauge** from the extensions puzzle icon and open its popup.
6. Click **Download / Warm Up Nano** once if the status badge says `Nano: downloadable` (or to verify latency if already ready).

## Supported Sites

- `https://chatgpt.com/*` and `https://chat.openai.com/*`
- `https://claude.ai/*`
- `https://gemini.google.com/*`

## Architecture

- **`background.js` (MV3 Service Worker):** Owns Chrome's built-in `LanguageModel` API session (exposed stably in extension contexts on Chrome 138+ without an Origin Trial), runs a shared single-concurrency evaluation queue across tabs, evaluates replies via `.clone()` + `finally { session.destroy() }`, and maintains a bounded 300-entry RAM-only LRU cache in `chrome.storage.session` (keyed by irreversible SHA-256 hashes—never raw prompt/reply text, never written to disk, wiped when Chrome closes).
- **`content.js`:** Lightweight DOM observer for ChatGPT, Claude, and Gemini with 1.5s text-stability debounce, streaming detection, Option B backfill (scores at most the single newest reply when opening an existing chat, plus all newly streamed replies), WeakMap/hash deduplication, and open Shadow DOM pills. Sends completed turns to `background.js` via `chrome.runtime.sendMessage`.
- **`prompt_config.js`:** Shared `enum_1call` prompt (`why` + 3-way `verdict` enum: `balanced`, `optimistic`, `high_risk`), strict JSON Schema, and head+tail truncation helper attached to `globalThis.__AI_OPTIMISM_PROMPT__`.
- **`popup.html` / `popup.js`:** Strict-CSP popup with live Nano status, enable/disable toggle, tab stats, manual rescan (`force: true` bypasses session cache), and first-run user-gesture Nano download/warmup.

## 0 / 1 / 2 UX Behavior

- **Level 0 (Calibrated):** **Completely invisible.** No badge or pill is injected so balanced or factual replies stay noise-free.
- **Level 1 (Optimistic nudge):** Subtle muted amber pill (`Optimistic · check caveats`).
- **Level 2 (High-cost trap):** Warm red/amber warning pill (`High-risk pitch · check baseline`).

Hover or click any pill to view a compact Shadow DOM popover with the 1-line rationale (`why`), category tag, on-device latency in ms, and a dismiss (`×`) button.

## Troubleshooting Gemini Nano Availability

If the popup shows `API unavailable`, `Nano: unavailable`, or a model crash error:

1. **Desktop Chrome 138+:** Built-in `LanguageModel` requires desktop Chrome 138+ on a supported GPU/CPU configuration.
2. **Model download state & crash reset:** Open `chrome://on-device-internals` (Model Status tab) to inspect whether Gemini Nano is downloaded, downloading, waiting on free disk space (~22 GB free space is typically required by Chrome's component updater), or hit a crash lockout (restart Chrome or reset from `chrome://on-device-internals`).
3. **First-time download:** Trigger the initial download using the popup's **Download / Warm Up Nano** button (which initializes a bare `LanguageModel.create({ monitor })` session without `initialPrompts` to avoid Chrome's `QuotaExceededError` during download, then resets the background worker session).
