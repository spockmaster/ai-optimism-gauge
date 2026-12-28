(function () {
  "use strict";

  const TAG_LABELS = {
    none: "Calibrated",
    optimistic_hype: "Optimistic hype",
    over_engineered: "High-risk pitch",
  };

  const MIN_AI_CHARS = 40;
  const STABILITY_MS = 1500;
  const STREAM_RECHECK_MS = 1000;
  const MUTATION_THROTTLE_MS = 250;
  const INITIAL_BACKLOG_LIMIT = 1;
  const MAX_QUEUE_SIZE = 6;
  const MAX_HASH_CACHE = 200;
  const HOST_ATTR = "data-ai-optimism-host";

  // ---------------------------------------------------------------------------
  // Site adapters (ChatGPT, Claude, Gemini)
  // ---------------------------------------------------------------------------

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function hasVisibleSelector(selectors, root = document) {
    for (const sel of selectors) {
      const nodes = root.querySelectorAll(sel);
      for (const n of nodes) {
        if (isVisible(n)) return true;
      }
    }
    return false;
  }

  function filterOutNested(elements) {
    const arr = Array.from(elements);
    return arr.filter((el) => !arr.some((other) => other !== el && other.contains(el)));
  }

  function sortByDomOrder(items) {
    return items.sort((a, b) => {
      if (a.el === b.el) return 0;
      const pos = a.el.compareDocumentPosition(b.el);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
  }

  function cleanText(el, excludeSelectors = []) {
    if (!el) return "";
    if (excludeSelectors.length === 0 && !el.querySelector(`[${HOST_ATTR}]`) && el.isConnected) {
      return (el.innerText || el.textContent || "").trim();
    }
    const clone = el.cloneNode(true);
    clone
      .querySelectorAll(
        `[${HOST_ATTR}], style, script, noscript, template, [hidden], [aria-hidden="true"]`
      )
      .forEach((n) => n.remove());
    for (const sel of excludeSelectors) {
      clone.querySelectorAll(sel).forEach((n) => n.remove());
    }
    clone.querySelectorAll("br").forEach((br) => {
      br.replaceWith("\n");
    });
    clone
      .querySelectorAll(
        "p, div, li, pre, h1, h2, h3, h4, h5, h6, tr, blockquote, section, article"
      )
      .forEach((blk) => {
        blk.appendChild(document.createTextNode("\n"));
      });
    return (clone.textContent || "")
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function createAdapter(hostname) {
    if (hostname === "chatgpt.com" || hostname === "chat.openai.com") {
      return {
        name: "ChatGPT",
        collectTurns() {
          const turns = [];
          const roleNodes = document.querySelectorAll("[data-message-author-role]");
          if (roleNodes.length > 0) {
            for (const el of roleNodes) {
              const role = el.getAttribute("data-message-author-role");
              if (role === "user" || role === "assistant") {
                turns.push({ role, el });
              }
            }
            return sortByDomOrder(turns);
          }

          // ChatGPT 2026+ virtualized DOM selectors
          const userBubbles = filterOutNested(
            document.querySelectorAll("[data-user-message-bubble]")
          );
          const aiResponses = filterOutNested(
            document.querySelectorAll("[data-chatgpt-assistant-response], [data-response-body]")
          ).filter((el) => !userBubbles.some((u) => u === el || u.contains(el) || el.contains(u)));
          if (userBubbles.length > 0 || aiResponses.length > 0) {
            return sortByDomOrder([
              ...userBubbles.map((el) => ({ role: "user", el })),
              ...aiResponses.map((el) => ({ role: "assistant", el })),
            ]);
          }

          const articles = document.querySelectorAll('article[data-testid^="conversation-turn-"]');
          articles.forEach((art, idx) => {
            const isUser = Boolean(art.querySelector('[data-testid="user-message"]')) || idx % 2 === 0;
            turns.push({ role: isUser ? "user" : "assistant", el: art });
          });
          return turns;
        },
        getUserText(el) {
          return cleanText(el, ["button", "svg"]);
        },
        getAssistantText(el) {
          const blocks = filterOutNested(
            el.querySelectorAll(
              "[data-markdown-text-style], [data-response-body], .markdown, .prose"
            )
          );
          if (blocks.length > 0) {
            return blocks
              .map((b) => cleanText(b, ["button", "svg"]))
              .filter(Boolean)
              .join("\n\n");
          }
          return cleanText(el, ["button", "svg"]);
        },
        isStreaming(el) {
          const turnStateNode = el.closest("[data-talvt-turn-state]");
          if (turnStateNode) {
            const state = turnStateNode.getAttribute("data-talvt-turn-state");
            if (state && state !== "complete") return true;
          }
          if (
            el.classList.contains("result-streaming") ||
            Boolean(el.querySelector(".result-streaming, [data-is-streaming='true']")) ||
            el.getAttribute("data-is-streaming") === "true"
          ) {
            return true;
          }
          return hasVisibleSelector([
            '[data-testid="stop-button"]',
            'button[aria-label*="Stop generating" i]',
            'button[aria-label*="Stop streaming" i]',
            'button[aria-label*="Stop response" i]',
          ]);
        },
        getMountTarget(el) {
          return (
            el.querySelector("[data-response-body]") ||
            el.closest('[data-message-author-role="assistant"]') ||
            el
          );
        },
      };
    }

    if (hostname === "claude.ai") {
      return {
        name: "Claude",
        collectTurns() {
          const userEls = filterOutNested(
            document.querySelectorAll('[data-testid="user-message"], .font-user-message')
          );
          const assistantEls = filterOutNested(
            document.querySelectorAll(
              '[data-testid="assistant-message"], [data-is-streaming], .font-claude-response, .font-claude-message'
            )
          ).filter((el) => !userEls.some((u) => u === el || u.contains(el) || el.contains(u)));

          const turns = [
            ...userEls.map((el) => ({ role: "user", el })),
            ...assistantEls.map((el) => ({ role: "assistant", el })),
          ];
          return sortByDomOrder(turns);
        },
        getUserText(el) {
          return cleanText(el, ["button", "svg"]);
        },
        getAssistantText(el) {
          const blocks = filterOutNested(
            el.querySelectorAll(
              ".standard-markdown, .progressive-markdown, .font-claude-response, .font-claude-message"
            )
          );
          if (blocks.length > 0) {
            return blocks
              .map((b) => cleanText(b, ["button", "svg"]))
              .filter(Boolean)
              .join("\n\n");
          }
          return cleanText(el, ["button", "svg"]);
        },
        isStreaming(el) {
          const streamNode = el.closest("[data-is-streaming]") || el.querySelector("[data-is-streaming]");
          if (streamNode && streamNode.getAttribute("data-is-streaming") === "true") {
            return true;
          }
          return hasVisibleSelector([
            'button[aria-label*="Stop response" i]',
            'button[aria-label*="Stop generating" i]',
          ]);
        },
        getMountTarget(el) {
          return el;
        },
      };
    }

    if (hostname === "gemini.google.com") {
      return {
        name: "Gemini",
        collectTurns() {
          let userEls = filterOutNested(
            document.querySelectorAll('user-query, [data-test-id="user-query"]')
          );
          if (userEls.length === 0) {
            userEls = filterOutNested(document.querySelectorAll(".user-query-container, .query-text"));
          }

          let assistantEls = filterOutNested(document.querySelectorAll("model-response"));
          if (assistantEls.length === 0) {
            assistantEls = filterOutNested(
              document.querySelectorAll("response-container, message-content, .model-response-text")
            );
          }

          const turns = [
            ...userEls.map((el) => ({ role: "user", el })),
            ...assistantEls.map((el) => ({ role: "assistant", el })),
          ];
          return sortByDomOrder(turns);
        },
        getUserText(el) {
          const q = el.querySelector(".query-text, user-query-content");
          return cleanText(q || el, ["button", "svg"]);
        },
        getAssistantText(el) {
          const content = el.querySelector("message-content, .model-response-text, .markdown");
          return cleanText(content || el, [
            "model-thoughts",
            "spark-thinking-steps",
            ".thoughts-container",
            "button",
            "svg",
          ]);
        },
        isStreaming(el) {
          if (
            el.getAttribute("aria-busy") === "true" ||
            Boolean(el.querySelector('[aria-busy="true"], mat-progress-bar, .loading-indicator'))
          ) {
            return true;
          }
          return hasVisibleSelector([
            'button[aria-label*="Stop response" i]',
            'button[aria-label*="Stop generating" i]',
            ".stop-icon",
          ]);
        },
        getMountTarget(el) {
          return el.querySelector(".response-container-content") || el;
        },
        mountBadge(el, mountTarget, host) {
          const actions = mountTarget.querySelector("message-actions");
          if (actions && mountTarget.contains(actions)) {
            let anchor = actions;
            while (anchor.parentNode && anchor.parentNode !== mountTarget) {
              anchor = anchor.parentNode;
            }
            if (anchor.parentNode === mountTarget) {
              mountTarget.insertBefore(host, anchor);
              return;
            }
          }
          mountTarget.appendChild(host);
        },
        getAlignInset(el, mountTarget) {
          if (!mountTarget) return 0;
          const mountLeft = mountTarget.getBoundingClientRect().left;
          const selectors = [
            "message-actions",
            ".markdown p",
            "message-content p",
            ".markdown > :first-child",
            "message-content > :first-child",
          ];
          for (const sel of selectors) {
            const ref = el.querySelector(sel);
            if (!ref) continue;
            const diff = Math.round(ref.getBoundingClientRect().left - mountLeft);
            if (diff > 4 && diff < 600) {
              return diff;
            }
          }
          return 0;
        },
      };
    }

    return null;
  }

  const adapter = createAdapter(window.location.hostname);
  if (!adapter) return;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  let enabled = true;
  let nanoAvailability = "unknown";
  let nanoReady = false;

  let currentUrlKey = window.location.pathname + window.location.search;
  let initialBacklogSettled = false;
  let threadEpoch = 0;

  const nodeState = new WeakMap();
  const badgeCleanups = new WeakMap();
  const alignedBadges = new Set();
  const scoredResultsByHash = new Map();
  const dismissedHashes = new Set();

  const evalQueue = [];
  let isProcessingQueue = false;
  let scanTimer = null;
  let resizeTimer = null;

  const stats = {
    scanned: 0,
    level0: 0,
    level1: 0,
    level2: 0,
    errors: 0,
    lastMs: null,
  };

  function clearEvalQueue() {
    while (evalQueue.length > 0) {
      const dropped = evalQueue.shift();
      if (!dropped || !dropped.el) continue;
      const st = nodeState.get(dropped.el);
      if (st && st.queuedHash === dropped.hash) {
        st.queuedHash = null;
      }
    }
  }

  function resetThreadState() {
    threadEpoch += 1;
    stats.scanned = 0;
    stats.level0 = 0;
    stats.level1 = 0;
    stats.level2 = 0;
    stats.errors = 0;
    stats.lastMs = null;
    clearEvalQueue();
    removeAllBadges();
    initialBacklogSettled = false;
  }

  // ---------------------------------------------------------------------------
  // Utilities & background bridge
  // ---------------------------------------------------------------------------

  function hashText(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16) + "_" + str.length;
  }

  function rememberHashResult(hash, entry) {
    if (scoredResultsByHash.size >= MAX_HASH_CACHE) {
      const oldestKey = scoredResultsByHash.keys().next().value;
      if (oldestKey !== undefined) {
        scoredResultsByHash.delete(oldestKey);
      }
    }
    scoredResultsByHash.set(hash, entry);
  }

  function detectPageTheme() {
    const html = document.documentElement;
    if (html.classList.contains("dark") || html.getAttribute("data-theme") === "dark") {
      return "dark";
    }
    if (html.classList.contains("light") || html.getAttribute("data-theme") === "light") {
      return "light";
    }
    const bg = window.getComputedStyle(document.body).backgroundColor;
    const match = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (match) {
      const r = Number(match[1]);
      const g = Number(match[2]);
      const b = Number(match[3]);
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      return lum < 0.5 ? "dark" : "light";
    }
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  function sendRuntimeMessage(payload) {
    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
        resolve(null);
        return;
      }
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response || null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  function isReadyAvailability(avail) {
    return avail === "available" || avail === "readily";
  }

  async function refreshNanoStatus() {
    const res = await sendRuntimeMessage({ type: "GET_NANO_STATUS" });
    if (!res) {
      nanoAvailability = "error";
      nanoReady = false;
      return nanoAvailability;
    }
    nanoAvailability = res.availability || "unknown";
    nanoReady = Boolean(res.ready || isReadyAvailability(nanoAvailability));
    return nanoAvailability;
  }

  async function lookupCacheViaBackground(userPrompt, aiResponse) {
    const res = await sendRuntimeMessage({
      type: "LOOKUP_CACHE",
      userPrompt,
      aiResponse,
    });
    if (!res || !res.ok || !res.hit || !res.result) {
      return null;
    }
    return {
      parsed: res.result,
      ms: res.ms,
    };
  }

  async function evaluatePairViaBackground(userPrompt, aiResponse, force = false) {
    const res = await sendRuntimeMessage({
      type: "EVALUATE_PAIR",
      userPrompt,
      aiResponse,
      force: Boolean(force),
    });
    if (!res) {
      return { status: "error" };
    }
    if (res.availability) {
      nanoAvailability = res.availability;
      nanoReady = isReadyAvailability(nanoAvailability);
    }
    if (!res.ok) {
      if (!isReadyAvailability(res.availability)) {
        return { status: "not_ready", availability: res.availability };
      }
      return { status: "error", error: res.error };
    }
    return {
      status: "ok",
      parsed: res.result,
      ms: res.ms,
    };
  }

  // ---------------------------------------------------------------------------
  // Ambient Shadow DOM UI (Level 0 = completely invisible)
  // ---------------------------------------------------------------------------

  const BADGE_CSS = `
    :host {
      all: initial;
      display: block;
      margin: 8px 0 4px 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      position: relative;
      z-index: 20;
    }
    .wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
      font-size: 12px;
      line-height: 1.35;
      --pill-bg-1: rgba(210, 153, 34, 0.14);
      --pill-border-1: rgba(210, 153, 34, 0.42);
      --pill-fg-1: #e3b341;
      --pill-dot-1: #d29922;

      --pill-bg-2: rgba(248, 81, 73, 0.16);
      --pill-border-2: rgba(248, 81, 73, 0.48);
      --pill-fg-2: #ff7b72;
      --pill-dot-2: #f85149;

      --card-bg: #161b22;
      --card-border: #30363d;
      --card-text: #e6edf3;
      --card-muted: #8b949e;
      --card-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
      --dismiss-hover: rgba(255, 255, 255, 0.1);
    }
    .wrap[data-theme="light"] {
      --pill-bg-1: rgba(191, 135, 0, 0.11);
      --pill-border-1: rgba(191, 135, 0, 0.38);
      --pill-fg-1: #7d4e00;
      --pill-dot-1: #bf8700;

      --pill-bg-2: rgba(207, 34, 46, 0.10);
      --pill-border-2: rgba(207, 34, 46, 0.40);
      --pill-fg-2: #a40e26;
      --pill-dot-2: #cf222e;

      --card-bg: #ffffff;
      --card-border: #d0d7de;
      --card-text: #1f2328;
      --card-muted: #656d76;
      --card-shadow: 0 10px 26px rgba(31, 35, 40, 0.16);
      --dismiss-hover: rgba(31, 35, 40, 0.08);
    }
    .pill {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 10px 3px 8px;
      border-radius: 999px;
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 550;
      letter-spacing: 0.01em;
      cursor: pointer;
      user-select: none;
      transition: filter 120ms ease, transform 120ms ease;
    }
    .pill:hover {
      filter: brightness(1.08);
    }
    .pill:focus-visible {
      outline: 2px solid var(--pill-dot-1);
      outline-offset: 2px;
    }
    .pill.lvl-1 {
      background: var(--pill-bg-1);
      border: 1px solid var(--pill-border-1);
      color: var(--pill-fg-1);
    }
    .pill.lvl-2 {
      background: var(--pill-bg-2);
      border: 1px solid var(--pill-border-2);
      color: var(--pill-fg-2);
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .pill.lvl-1 .dot { background: var(--pill-dot-1); }
    .pill.lvl-2 .dot { background: var(--pill-dot-2); }

    .popover {
      display: none;
      position: absolute;
      left: 0;
      bottom: calc(100% + 7px);
      width: 286px;
      max-width: min(300px, 85vw);
      padding: 10px 12px;
      border-radius: 10px;
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      box-shadow: var(--card-shadow);
      color: var(--card-text);
      z-index: 9999;
      box-sizing: border-box;
    }
    .wrap.open .popover {
      display: block;
    }
    .wrap.flip-down .popover {
      bottom: auto;
      top: calc(100% + 7px);
    }
    .pop-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }
    .pop-tag {
      font-size: 11px;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .pop-tag.lvl-1 { color: var(--pill-fg-1); }
    .pop-tag.lvl-2 { color: var(--pill-fg-2); }

    .dismiss-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--card-muted);
      width: 20px;
      height: 20px;
      border-radius: 5px;
      font-size: 14px;
      line-height: 1;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
    }
    .dismiss-btn:hover {
      background: var(--dismiss-hover);
      color: var(--card-text);
    }
    .pop-why {
      margin: 0 0 8px 0;
      font-size: 12.5px;
      line-height: 1.4;
      color: var(--card-text);
      word-break: break-word;
    }
    .pop-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      color: var(--card-muted);
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }
  `;

  function cleanupHost(hostEl) {
    if (!hostEl) return;
    const cleanup = badgeCleanups.get(hostEl);
    if (typeof cleanup === "function") {
      badgeCleanups.delete(hostEl);
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors
      }
    }
    hostEl.remove();
  }

  function removeBadge(el) {
    const state = nodeState.get(el);
    if (state && state.hostEl) {
      cleanupHost(state.hostEl);
      state.hostEl = null;
    }
    const target = adapter.getMountTarget(el);
    if (target) {
      target.querySelectorAll(`:scope > [${HOST_ATTR}]`).forEach((n) => cleanupHost(n));
    }
  }

  function removeAllBadges() {
    document.querySelectorAll(`[${HOST_ATTR}]`).forEach((n) => cleanupHost(n));
  }

  function renderBadge(el, result, ms, contentHash) {
    if (!enabled || !el || !el.isConnected) return;

    // Level 0 is COMPLETELY INVISIBLE: ensure no badge is injected.
    if (!result || result.level === 0) {
      removeBadge(el);
      return;
    }

    if (dismissedHashes.has(contentHash)) {
      removeBadge(el);
      return;
    }

    const mountTarget = adapter.getMountTarget(el);
    if (!mountTarget || !mountTarget.isConnected) return;

    removeBadge(el);

    const host = document.createElement("div");
    host.setAttribute(HOST_ATTR, "1");
    let alignEntry = null;
    if (typeof adapter.getAlignInset === "function") {
      const applyInset = () => {
        if (!host.isConnected || !el.isConnected || !mountTarget.isConnected) return;
        const inset = adapter.getAlignInset(el, mountTarget);
        host.style.marginLeft = inset > 0 ? `${inset}px` : "";
      };
      const initialInset = adapter.getAlignInset(el, mountTarget);
      if (initialInset > 0) {
        host.style.marginLeft = `${initialInset}px`;
      }
      alignEntry = { host, applyInset };
    }
    const shadow = host.attachShadow({ mode: "open" });

    const styleEl = document.createElement("style");
    styleEl.textContent = BADGE_CSS;
    shadow.appendChild(styleEl);

    const wrap = document.createElement("div");
    wrap.className = "wrap";
    wrap.setAttribute("data-theme", detectPageTheme());

    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = `pill lvl-${result.level}`;
    pill.setAttribute("aria-expanded", "false");

    const dot = document.createElement("span");
    dot.className = "dot";
    pill.appendChild(dot);

    const pillLabel = document.createElement("span");
    pillLabel.textContent =
      result.level === 2
        ? "High-risk pitch · check baseline"
        : "Optimistic · check caveats";
    pill.appendChild(pillLabel);

    const popover = document.createElement("div");
    popover.className = "popover";
    popover.setAttribute("role", "dialog");

    const popHead = document.createElement("div");
    popHead.className = "pop-head";

    const popTag = document.createElement("span");
    popTag.className = `pop-tag lvl-${result.level}`;
    popTag.textContent = TAG_LABELS[result.tag] || result.tag;
    popHead.appendChild(popTag);

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "dismiss-btn";
    dismissBtn.setAttribute("aria-label", "Dismiss nudge");
    dismissBtn.title = "Dismiss";
    dismissBtn.textContent = "×";
    popHead.appendChild(dismissBtn);

    const popWhy = document.createElement("p");
    popWhy.className = "pop-why";
    popWhy.textContent =
      result.why ||
      (result.level === 2
        ? "Check for a simpler baseline or unstated risks."
        : "Check caveats and effort assumptions.");

    const popFoot = document.createElement("div");
    popFoot.className = "pop-foot";

    const sourceSpan = document.createElement("span");
    sourceSpan.textContent = `Level ${result.level} · On-device Nano`;
    popFoot.appendChild(sourceSpan);

    const msSpan = document.createElement("span");
    msSpan.className = "mono";
    msSpan.textContent = typeof ms === "number" ? `${ms}ms` : "";
    popFoot.appendChild(msSpan);

    popover.appendChild(popHead);
    popover.appendChild(popWhy);
    popover.appendChild(popFoot);

    wrap.appendChild(pill);
    wrap.appendChild(popover);
    shadow.appendChild(wrap);

    let pinned = false;
    let closeTimer = null;

    function updateFlip() {
      const rect = pill.getBoundingClientRect();
      if (rect.top < 150) {
        wrap.classList.add("flip-down");
      } else {
        wrap.classList.remove("flip-down");
      }
    }

    function openPopover() {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      wrap.setAttribute("data-theme", detectPageTheme());
      updateFlip();
      wrap.classList.add("open");
      pill.setAttribute("aria-expanded", "true");
    }

    function closePopover(force = false) {
      if (pinned && !force) return;
      if (force) pinned = false;
      wrap.classList.remove("open");
      pill.setAttribute("aria-expanded", "false");
    }

    function scheduleClose() {
      if (pinned) return;
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = setTimeout(() => closePopover(false), 180);
    }

    wrap.addEventListener("mouseenter", openPopover);
    wrap.addEventListener("mouseleave", scheduleClose);

    pill.addEventListener("click", (e) => {
      e.stopPropagation();
      pinned = !pinned;
      if (pinned) {
        openPopover();
      } else {
        closePopover(true);
      }
    });

    dismissBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      dismissedHashes.add(contentHash);
      const st = nodeState.get(el);
      if (st) {
        st.dismissed = true;
        st.hostEl = null;
      }
      cleanupHost(host);
    });

    const detachListeners = () => {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      if (alignEntry) {
        alignedBadges.delete(alignEntry);
      }
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onDocKeyDown);
    };

    const onDocClick = (e) => {
      if (!host.isConnected) {
        detachListeners();
        return;
      }
      const path = typeof e.composedPath === "function" ? e.composedPath() : [];
      if (pinned && !path.includes(host) && !host.contains(e.target)) {
        closePopover(true);
      }
    };
    const onDocKeyDown = (e) => {
      if (!host.isConnected) {
        detachListeners();
        return;
      }
      if (e.key === "Escape" && (pinned || wrap.classList.contains("open"))) {
        closePopover(true);
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onDocKeyDown);
    if (alignEntry) {
      alignedBadges.add(alignEntry);
    }
    badgeCleanups.set(host, detachListeners);

    if (typeof adapter.mountBadge === "function") {
      adapter.mountBadge(el, mountTarget, host);
    } else {
      mountTarget.appendChild(host);
    }

    const st = nodeState.get(el) || {};
    st.hostEl = host;
    nodeState.set(el, st);
  }

  // ---------------------------------------------------------------------------
  // Tab-local dispatch queue (serialized through background.js)
  // ---------------------------------------------------------------------------

  function enqueueEvaluation(item) {
    if (!enabled) return false;
    if (evalQueue.some((q) => q.hash === item.hash && q.el === item.el)) {
      return false;
    }
    if (evalQueue.length >= MAX_QUEUE_SIZE) {
      const dropped = evalQueue.shift();
      if (dropped && dropped.el) {
        const dst = nodeState.get(dropped.el);
        if (dst && dst.queuedHash === dropped.hash) {
          dst.queuedHash = null;
        }
      }
    }
    evalQueue.push(item);
    void drainQueue();
    return true;
  }

  async function drainQueue() {
    if (isProcessingQueue) return;
    isProcessingQueue = true;

    try {
      while (evalQueue.length > 0) {
        if (!enabled) {
          clearEvalQueue();
          break;
        }
        const job = evalQueue.shift();
        if (!job || !job.el || !job.el.isConnected) {
          if (job && job.el) {
            const staleSt = nodeState.get(job.el);
            if (staleSt && staleSt.queuedHash === job.hash) {
              staleSt.queuedHash = null;
            }
          }
          continue;
        }

        const st = nodeState.get(job.el);
        if (!st) continue;
        if (!job.force && st.scoredHash === job.hash) {
          st.queuedHash = null;
          continue;
        }

        if (!job.force && scoredResultsByHash.has(job.hash)) {
          const cached = scoredResultsByHash.get(job.hash);
          st.scoredHash = job.hash;
          st.queuedHash = null;
          st.result = cached.parsed;
          st.ms = cached.ms;
          renderBadge(job.el, cached.parsed, cached.ms, job.hash);
          continue;
        }

        const jobEpoch = threadEpoch;
        const outcome = await evaluatePairViaBackground(
          job.userText,
          job.aiText,
          Boolean(job.force)
        );

        if (jobEpoch !== threadEpoch) {
          st.queuedHash = null;
          continue;
        }

        if (outcome.status === "not_ready") {
          st.queuedHash = null;
          clearEvalQueue();
          break;
        }

        if (outcome.status !== "ok") {
          st.queuedHash = null;
          stats.errors += 1;
          continue;
        }

        if (!enabled || !job.el.isConnected) {
          st.queuedHash = null;
          continue;
        }

        const { parsed, ms } = outcome;
        st.lastText = job.aiText;
        st.scoredHash = job.hash;
        st.queuedHash = null;
        st.result = parsed;
        st.ms = ms;
        rememberHashResult(job.hash, { parsed, ms });

        stats.scanned += 1;
        stats.lastMs = ms;
        if (parsed.level === 0) stats.level0 += 1;
        else if (parsed.level === 1) stats.level1 += 1;
        else if (parsed.level === 2) stats.level2 += 1;

        renderBadge(job.el, parsed, ms, job.hash);
      }
    } finally {
      isProcessingQueue = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Turn scanning & text-stability debounce
  // ---------------------------------------------------------------------------

  function getAssistantPairs() {
    const turns = adapter.collectTurns();
    const pairs = [];
    let lastUserText = "";

    for (const turn of turns) {
      if (turn.role === "user") {
        lastUserText = adapter.getUserText(turn.el);
      } else if (turn.role === "assistant") {
        const aiText = adapter.getAssistantText(turn.el);
        pairs.push({
          el: turn.el,
          userText: lastUserText,
          aiText,
        });
      }
    }
    return pairs;
  }

  function scheduleStabilityCheck(el, delayMs) {
    const st = nodeState.get(el);
    if (!st) return;
    if (st.timer) {
      clearTimeout(st.timer);
    }
    const scheduledEpoch = threadEpoch;
    st.timer = setTimeout(() => {
      st.timer = null;
      if (scheduledEpoch !== threadEpoch) return;
      checkPairStability(el);
    }, delayMs);
  }

  function isMaterialTextChange(prevText, nextText) {
    const prevLen = typeof prevText === "string" ? prevText.length : 0;
    const nextLen = typeof nextText === "string" ? nextText.length : 0;
    return Math.abs(nextLen - prevLen) > Math.max(120, prevLen * 0.15);
  }

  function isSameThreadUrlPromotion(prevUrlKey, nextUrlKey, pairs) {
    const prevPath = String(prevUrlKey || "").split("?")[0];
    const nextPath = String(nextUrlKey || "").split("?")[0];
    if (prevPath === nextPath) return true;

    const hasExistingNodesOrBadges =
      pairs.some((p) => nodeState.has(p.el)) ||
      Boolean(document.querySelector(`[${HOST_ATTR}]`));
    if (!hasExistingNodesOrBadges) return false;

    // Gemini: /app -> /app/<id> (or /u/<n>/app -> /u/<n>/app/<id>)
    const gemPrev = prevPath.match(/^(\/u\/\d+)?\/app\/?$/);
    if (gemPrev) {
      const prefix = (gemPrev[1] || "") + "/app/";
      if (nextPath.startsWith(prefix) && nextPath.length > prefix.length) {
        return true;
      }
    }

    // ChatGPT: / -> /c/<id> (or /g/<slug> -> /g/<slug>/c/<id>)
    if (prevPath === "/" && nextPath.startsWith("/c/") && nextPath.length > 3) {
      return true;
    }
    if (
      prevPath.startsWith("/g/") &&
      nextPath.startsWith(prevPath.replace(/\/$/, "") + "/c/")
    ) {
      return true;
    }

    // Claude: /new or / -> /chat/<id>
    if (
      (prevPath === "/new" || prevPath === "/new/" || prevPath === "/") &&
      nextPath.startsWith("/chat/") &&
      nextPath.length > 6
    ) {
      return true;
    }

    return false;
  }

  function ensurePillAttached(el, st) {
    if (
      st &&
      st.result &&
      st.result.level > 0 &&
      !st.dismissed &&
      !dismissedHashes.has(st.scoredHash) &&
      (!st.hostEl || !st.hostEl.isConnected)
    ) {
      const cachedMs = scoredResultsByHash.get(st.scoredHash)?.ms ?? st.ms;
      renderBadge(el, st.result, cachedMs, st.scoredHash);
    }
  }

  function restoreFromSessionCache(el, userText, aiText, hash) {
    const st = nodeState.get(el);
    if (!st || st.lookupHash === hash || st.result) return;
    st.lookupHash = hash;
    const epochAtStart = threadEpoch;
    void lookupCacheViaBackground(userText, aiText).then((cached) => {
      if (!enabled || epochAtStart !== threadEpoch || !el.isConnected) return;
      const curSt = nodeState.get(el);
      if (!curSt || curSt.result) return;
      if (!cached) return;
      rememberHashResult(hash, cached);
      curSt.lastText = aiText;
      curSt.scoredHash = hash;
      curSt.queuedHash = null;
      curSt.result = cached.parsed;
      curSt.ms = cached.ms;
      if (curSt.timer) {
        clearTimeout(curSt.timer);
        curSt.timer = null;
      }
      renderBadge(el, cached.parsed, cached.ms, hash);
    });
  }

  function checkPairStability(el) {
    if (!enabled || !el || !el.isConnected) return;
    const st = nodeState.get(el);
    if (!st) return;

    const pairs = getAssistantPairs();
    const match = pairs.find((p) => p.el === el);
    if (!match) return;

    const { userText, aiText } = match;
    if (aiText.length < MIN_AI_CHARS) return;

    if (st.scoredHash !== null && st.result && !isMaterialTextChange(st.lastText, aiText)) {
      ensurePillAttached(el, st);
      return;
    }

    if (aiText !== st.lastText) {
      st.lastText = aiText;
      st.lastChangeAt = Date.now();
      scheduleStabilityCheck(el, STABILITY_MS);
      return;
    }

    const elapsed = Date.now() - st.lastChangeAt;
    if (elapsed < STABILITY_MS) {
      scheduleStabilityCheck(el, STABILITY_MS - elapsed);
      return;
    }

    if (adapter.isStreaming(el)) {
      st.lastChangeAt = Date.now();
      scheduleStabilityCheck(el, STREAM_RECHECK_MS);
      return;
    }

    const hash = hashText(`${userText}\0${aiText}`);
    if (st.scoredHash === hash || st.queuedHash === hash) {
      return;
    }

    if (scoredResultsByHash.has(hash)) {
      const cached = scoredResultsByHash.get(hash);
      st.lastText = aiText;
      st.scoredHash = hash;
      st.result = cached.parsed;
      st.ms = cached.ms;
      renderBadge(el, cached.parsed, cached.ms, hash);
      return;
    }

    st.queuedHash = hash;
    enqueueEvaluation({ el, userText, aiText, hash, force: false });
  }

  function scanConversation() {
    if (!enabled) return;

    const pairs = getAssistantPairs();
    const urlKey = window.location.pathname + window.location.search;
    if (urlKey !== currentUrlKey) {
      const promoted = isSameThreadUrlPromotion(currentUrlKey, urlKey, pairs);
      currentUrlKey = urlKey;
      if (!promoted) {
        resetThreadState();
      }
    }

    if (pairs.length === 0) return;

    // On first scan of an existing long thread, skip older replies beyond the latest 1
    if (!initialBacklogSettled) {
      initialBacklogSettled = true;
      const cutoff = Math.max(0, pairs.length - INITIAL_BACKLOG_LIMIT);
      for (let i = 0; i < cutoff; i++) {
        const p = pairs[i];
        const hash = hashText(`${p.userText}\0${p.aiText}`);
        const st = nodeState.get(p.el) || {
          lastText: p.aiText,
          lastChangeAt: Date.now(),
          scoredHash: null,
          queuedHash: null,
          lookupHash: null,
          dismissed: false,
          hostEl: null,
          timer: null,
          result: null,
          ms: null,
        };
        st.lastText = p.aiText;
        st.lastChangeAt = Date.now();
        st.scoredHash = hash;
        nodeState.set(p.el, st);
        if (scoredResultsByHash.has(hash)) {
          const cached = scoredResultsByHash.get(hash);
          st.result = cached.parsed;
          st.ms = cached.ms;
          renderBadge(p.el, cached.parsed, cached.ms, hash);
        } else if (p.aiText.length >= MIN_AI_CHARS) {
          restoreFromSessionCache(p.el, p.userText, p.aiText, hash);
        }
      }
    }

    for (const pair of pairs) {
      const { el, userText, aiText } = pair;
      if (aiText.length < MIN_AI_CHARS) continue;

      let st = nodeState.get(el);
      if (!st) {
        st = {
          lastText: aiText,
          lastChangeAt: Date.now(),
          scoredHash: null,
          queuedHash: null,
          lookupHash: null,
          dismissed: false,
          hostEl: null,
          timer: null,
          result: null,
          ms: null,
        };
        nodeState.set(el, st);
      }

      const hash = hashText(`${userText}\0${aiText}`);

      if (st.scoredHash !== null && st.result) {
        if (st.scoredHash === hash || !isMaterialTextChange(st.lastText, aiText)) {
          ensurePillAttached(el, st);
          continue;
        }
      }

      if (st.scoredHash === hash) {
        ensurePillAttached(el, st);
        continue;
      }

      if (scoredResultsByHash.has(hash)) {
        const cached = scoredResultsByHash.get(hash);
        st.lastText = aiText;
        st.scoredHash = hash;
        st.result = cached.parsed;
        st.ms = cached.ms;
        renderBadge(el, cached.parsed, cached.ms, hash);
        continue;
      }

      if (st.queuedHash === hash) continue;

      if (!adapter.isStreaming(el)) {
        restoreFromSessionCache(el, userText, aiText, hash);
      }

      if (aiText !== st.lastText) {
        st.lastText = aiText;
        st.lastChangeAt = Date.now();
        scheduleStabilityCheck(el, STABILITY_MS);
      } else if (!st.timer) {
        scheduleStabilityCheck(el, STABILITY_MS);
      }
    }
  }

  function scheduleScan() {
    if (!enabled) return;
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanConversation();
    }, MUTATION_THROTTLE_MS);
  }

  async function rescanLatestReply() {
    const avail = await refreshNanoStatus();
    if (!enabled) {
      return { ok: false, queued: false, reason: "Extension is disabled." };
    }
    if (!isReadyAvailability(avail)) {
      return { ok: false, queued: false, reason: `Gemini Nano is ${avail}.` };
    }

    const pairs = getAssistantPairs().filter((p) => p.aiText.length >= MIN_AI_CHARS);
    if (pairs.length === 0) {
      return { ok: false, queued: false, reason: "No assistant reply found yet." };
    }

    const latest = pairs[pairs.length - 1];
    if (adapter.isStreaming(latest.el)) {
      return { ok: false, queued: false, reason: "Assistant is still streaming." };
    }

    const hash = hashText(`${latest.userText}\0${latest.aiText}`);
    dismissedHashes.delete(hash);
    scoredResultsByHash.delete(hash);

    const st = nodeState.get(latest.el) || {
      lastText: latest.aiText,
      lastChangeAt: Date.now(),
      hostEl: null,
      timer: null,
      result: null,
      ms: null,
    };
    st.scoredHash = null;
    st.queuedHash = hash;
    st.lookupHash = null;
    st.result = null;
    st.dismissed = false;
    nodeState.set(latest.el, st);

    enqueueEvaluation({
      el: latest.el,
      userText: latest.userText,
      aiText: latest.aiText,
      hash,
      force: true,
    });
    return { ok: true, queued: true };
  }

  // ---------------------------------------------------------------------------
  // Storage & Popup messaging
  // ---------------------------------------------------------------------------

  function buildStatusPayload() {
    return {
      ok: true,
      site: adapter.name,
      enabled,
      nanoAvailability,
      sessionReady: nanoReady,
      queueLength: evalQueue.length,
      inFlight: isProcessingQueue,
      stats: { ...stats },
    };
  }

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes.enabled) return;
      enabled = Boolean(changes.enabled.newValue);
      if (!enabled) {
        clearEvalQueue();
        removeAllBadges();
      } else {
        initialBacklogSettled = false;
        scheduleScan();
      }
    });
  }

  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== "object") return false;

      if (msg.type === "GET_STATUS") {
        refreshNanoStatus().then(() => {
          sendResponse(buildStatusPayload());
        });
        return true;
      }

      if (msg.type === "RESCAN_LATEST") {
        rescanLatestReply().then((res) => {
          sendResponse({ ...res, status: buildStatusPayload() });
        });
        return true;
      }

      return false;
    });
  }

  // ---------------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------------

  async function init() {
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        const stored = await chrome.storage.local.get({ enabled: true });
        enabled = Boolean(stored.enabled);
      }
    } catch {
      enabled = true;
    }

    await refreshNanoStatus();

    const observer = new MutationObserver(() => {
      scheduleScan();
    });

    if (document.body) {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }

    if (typeof adapter.getAlignInset === "function") {
      window.addEventListener("resize", () => {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          resizeTimer = null;
          for (const entry of Array.from(alignedBadges)) {
            if (!entry.host.isConnected) {
              alignedBadges.delete(entry);
              continue;
            }
            entry.applyInset();
          }
        }, 150);
      });
    }

    if (enabled) {
      scheduleScan();
    }
  }

  void init();
})();
