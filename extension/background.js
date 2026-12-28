importScripts("prompt_config.js");

(function () {
  "use strict";

  const CFG = globalThis.__AI_OPTIMISM_PROMPT__;
  if (!CFG) return;

  const { SYSTEM_PROMPT, SCHEMA, formatPairInput, parseModelOutput } = CFG;

  const MAX_SHARED_QUEUE = 12;
  const SESSION_CACHE_KEY = "aog_session_cache_v1";
  const MAX_CACHE_ENTRIES = 300;
  const EVAL_TIMEOUT_MS = 30000;
  const CRASH_LOCKOUT_RE = /model process crashed too many times/i;
  const NO_RETRY_PROMPT_RE = /destroyed|invalidstate|session|abort|quota|timed out/i;

  let baseSession = null;
  let baseSessionPromise = null;
  let sessionEpoch = 0;

  const evalQueue = [];
  let isDraining = false;

  // Bounded RAM-only LRU cache (insertion order: oldest first, newest last).
  // Persisted under a single key in chrome.storage.session (MV3 TRUSTED_CONTEXTS
  // only: unreadable by webpages/content scripts, never written to disk, wiped on
  // browser close) with graceful in-memory fallback.
  const lruCache = new Map();
  let cacheLoaded = false;
  let cacheLoadPromise = null;

  function hasSessionStorage() {
    return (
      typeof chrome !== "undefined" &&
      Boolean(chrome.storage) &&
      Boolean(chrome.storage.session) &&
      typeof chrome.storage.session.get === "function" &&
      typeof chrome.storage.session.set === "function"
    );
  }

  function fnv1aPairHash(input) {
    let h1 = 2166136261;
    let h2 = 2166136261;
    for (let i = 0; i < input.length; i++) {
      const c = input.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 16777619);
      h2 ^= (c + i) & 0xffff;
      h2 = Math.imul(h2, 16777619);
    }
    return (
      "fnv_" +
      (h1 >>> 0).toString(16).padStart(8, "0") +
      (h2 >>> 0).toString(16).padStart(8, "0") +
      "_" +
      input.length
    );
  }

  async function computePairHash(userPrompt, aiResponse) {
    const raw = `${userPrompt}\n---\n${aiResponse}`;
    try {
      if (
        typeof crypto !== "undefined" &&
        crypto.subtle &&
        typeof crypto.subtle.digest === "function" &&
        typeof TextEncoder !== "undefined"
      ) {
        const bytes = new TextEncoder().encode(raw);
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const view = new Uint8Array(digest);
        let hex = "";
        for (let i = 0; i < view.length; i++) {
          hex += view[i].toString(16).padStart(2, "0");
        }
        return "sha256_" + hex;
      }
    } catch {
      // Fallback to irreversible dual FNV-1a hash
    }
    return fnv1aPairHash(raw);
  }

  function isValidCachedEntry(val) {
    return (
      Boolean(val) &&
      typeof val === "object" &&
      Boolean(val.result) &&
      typeof val.result === "object" &&
      typeof val.result.level === "number"
    );
  }

  function trimLruCache() {
    while (lruCache.size > MAX_CACHE_ENTRIES) {
      const oldestKey = lruCache.keys().next().value;
      if (oldestKey === undefined) break;
      lruCache.delete(oldestKey);
    }
  }

  async function ensureCacheLoaded() {
    if (cacheLoaded) return;
    if (cacheLoadPromise) {
      await cacheLoadPromise;
      return;
    }

    cacheLoadPromise = (async () => {
      if (hasSessionStorage()) {
        try {
          const data = await chrome.storage.session.get(SESSION_CACHE_KEY);
          const stored = data ? data[SESSION_CACHE_KEY] : null;
          if (Array.isArray(stored)) {
            for (const pair of stored) {
              if (
                Array.isArray(pair) &&
                typeof pair[0] === "string" &&
                isValidCachedEntry(pair[1])
              ) {
                lruCache.delete(pair[0]);
                lruCache.set(pair[0], {
                  result: pair[1].result,
                  ms: typeof pair[1].ms === "number" ? pair[1].ms : 0,
                  ts: typeof pair[1].ts === "number" ? pair[1].ts : Date.now(),
                });
              }
            }
          } else if (stored && typeof stored === "object") {
            for (const [k, v] of Object.entries(stored)) {
              if (isValidCachedEntry(v)) {
                lruCache.delete(k);
                lruCache.set(k, {
                  result: v.result,
                  ms: typeof v.ms === "number" ? v.ms : 0,
                  ts: typeof v.ts === "number" ? v.ts : Date.now(),
                });
              }
            }
          }
          trimLruCache();
        } catch {
          // Fallback cleanly to in-memory Map
        }
      }
      cacheLoaded = true;
    })();

    try {
      await cacheLoadPromise;
    } finally {
      cacheLoadPromise = null;
    }
  }

  async function persistCache() {
    if (!hasSessionStorage()) return;
    try {
      const entries = Array.from(lruCache.entries());
      await chrome.storage.session.set({ [SESSION_CACHE_KEY]: entries });
    } catch {
      // Ignore transient session storage errors; in-memory Map remains intact
    }
  }

  async function getCachedEvaluation(cacheKey) {
    await ensureCacheLoaded();
    if (!lruCache.has(cacheKey)) {
      return null;
    }
    const entry = lruCache.get(cacheKey);
    // Refresh LRU order (move hit to most-recently-used tail)
    lruCache.delete(cacheKey);
    lruCache.set(cacheKey, entry);
    await persistCache();
    return entry;
  }

  async function setCachedEvaluation(cacheKey, result, ms) {
    await ensureCacheLoaded();
    lruCache.delete(cacheKey);
    lruCache.set(cacheKey, {
      result,
      ms: typeof ms === "number" ? ms : 0,
      ts: Date.now(),
    });
    trimLruCache();
    await persistCache();
  }

  function isReadyAvailability(avail) {
    return avail === "available" || avail === "readily";
  }

  function formatNanoError(err) {
    const raw = err instanceof Error ? err.message : String(err || "Unknown error");
    if (CRASH_LOCKOUT_RE.test(raw)) {
      return "The model process crashed too many times. Open chrome://on-device-internals or restart Chrome to reset Gemini Nano.";
    }
    return raw;
  }

  function isCrashLockoutError(err) {
    const raw = err instanceof Error ? err.message : String(err || "");
    return CRASH_LOCKOUT_RE.test(raw);
  }

  function isTimeoutError(err) {
    const raw = err instanceof Error ? err.message : String(err || "");
    return /timed out/i.test(raw);
  }

  function withTimeout(promise, ms, label, onTimeout) {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (typeof onTimeout === "function") {
          try {
            onTimeout();
          } catch {
            // Ignore timeout hook errors
          }
        }
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
  }

  async function getNanoStatus() {
    if (typeof self.LanguageModel === "undefined") {
      return {
        supported: false,
        availability: "unsupported",
        ready: false,
      };
    }
    try {
      const availability = await self.LanguageModel.availability();
      return {
        supported: true,
        availability,
        ready: isReadyAvailability(availability),
      };
    } catch (err) {
      return {
        supported: true,
        availability: "error",
        ready: false,
        error: formatNanoError(err),
      };
    }
  }

  function destroyBaseSession() {
    sessionEpoch += 1;
    if (baseSession) {
      try {
        baseSession.destroy();
      } catch {
        // Ignore cleanup errors
      }
      baseSession = null;
    }
  }

  async function ensureBaseSession() {
    if (baseSession) {
      return { session: baseSession, availability: "available", error: null };
    }
    if (baseSessionPromise) {
      return baseSessionPromise;
    }

    const epochAtStart = sessionEpoch;
    baseSessionPromise = (async () => {
      const status = await getNanoStatus();
      // Auto-initialize ONLY when already available/readily; stay silent otherwise.
      if (!status.ready) {
        return {
          session: null,
          availability: status.availability,
          error: status.error || `Gemini Nano is ${status.availability}`,
        };
      }

      let created = null;
      let createErr = null;
      try {
        created = await self.LanguageModel.create({
          initialPrompts: [{ role: "system", content: SYSTEM_PROMPT }],
          expectedInputs: [{ type: "text", languages: ["en"] }],
          expectedOutputs: [{ type: "text", languages: ["en"] }],
        });
      } catch (err1) {
        if (isCrashLockoutError(err1)) {
          created = null;
          createErr = err1;
        } else {
          try {
            created = await self.LanguageModel.create({
              initialPrompts: [{ role: "system", content: SYSTEM_PROMPT }],
            });
          } catch (err2) {
            created = null;
            createErr = err2;
          }
        }
      }

      if (epochAtStart !== sessionEpoch) {
        if (created) {
          try {
            created.destroy();
          } catch {
            // Ignore cleanup errors
          }
        }
        return {
          session: null,
          availability: status.availability,
          error: "Session reset during initialization",
        };
      }

      baseSession = created;
      return {
        session: baseSession,
        availability: status.availability,
        error: createErr ? formatNanoError(createErr) : null,
      };
    })();

    try {
      return await baseSessionPromise;
    } finally {
      baseSessionPromise = null;
    }
  }

  async function promptWithClone(base, inputText) {
    const session = await withTimeout(
      base.clone(),
      EVAL_TIMEOUT_MS,
      "Session clone",
      () => destroyBaseSession()
    );
    const t0 = performance.now();
    try {
      const runPrompt = (options) => {
        const controller =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        const opts = controller ? { ...options, signal: controller.signal } : options;
        return withTimeout(
          session.prompt(inputText, opts),
          EVAL_TIMEOUT_MS,
          "Model prompt",
          () => {
            if (controller) {
              try {
                controller.abort();
              } catch {
                // Ignore abort errors
              }
            }
            destroyBaseSession();
          }
        );
      };

      let raw;
      try {
        raw = await runPrompt({
          responseConstraint: SCHEMA,
          omitResponseConstraintInput: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (NO_RETRY_PROMPT_RE.test(msg) || isCrashLockoutError(err)) {
          throw err;
        }
        raw = await runPrompt({
          responseConstraint: SCHEMA,
        });
      }
      const ms = Math.round(performance.now() - t0);
      const result = parseModelOutput(raw);
      return { result, ms };
    } finally {
      try {
        session.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  async function runSingleEvaluation(userPrompt, aiResponse, cacheKey, force) {
    if (!force) {
      const cached = await getCachedEvaluation(cacheKey);
      if (cached) {
        return {
          ok: true,
          result: cached.result,
          ms: cached.ms,
          cached: true,
          availability: "available",
        };
      }
    }

    const inputText = formatPairInput(userPrompt, aiResponse);

    let init = await ensureBaseSession();
    if (!init.session) {
      return {
        ok: false,
        availability: init.availability,
        error: init.error || `Gemini Nano is ${init.availability}`,
      };
    }

    try {
      const { result, ms } = await promptWithClone(init.session, inputText);
      await setCachedEvaluation(cacheKey, result, ms);
      return {
        ok: true,
        result,
        ms,
        cached: false,
        availability: init.availability,
      };
    } catch (firstErr) {
      destroyBaseSession();
      if (isCrashLockoutError(firstErr) || isTimeoutError(firstErr)) {
        return {
          ok: false,
          availability: init.availability,
          error: formatNanoError(firstErr),
        };
      }

      // Recover cleanly once if base session was invalidated or destroyed
      init = await ensureBaseSession();
      if (!init.session) {
        return {
          ok: false,
          availability: init.availability,
          error: init.error || `Gemini Nano is ${init.availability}`,
        };
      }
      try {
        const { result, ms } = await promptWithClone(init.session, inputText);
        await setCachedEvaluation(cacheKey, result, ms);
        return {
          ok: true,
          result,
          ms,
          cached: false,
          availability: init.availability,
        };
      } catch (retryErr) {
        destroyBaseSession();
        return {
          ok: false,
          availability: init.availability,
          error: formatNanoError(retryErr),
        };
      }
    }
  }

  function enqueueEvaluation(userPrompt, aiResponse, cacheKey, force) {
    return new Promise((resolve) => {
      if (evalQueue.length >= MAX_SHARED_QUEUE) {
        const dropped = evalQueue.shift();
        if (dropped) {
          dropped.resolve({
            ok: false,
            availability: "available",
            error: "Evaluation queue saturated",
          });
        }
      }
      evalQueue.push({ userPrompt, aiResponse, cacheKey, force, resolve });
      void drainQueue();
    });
  }

  async function drainQueue() {
    if (isDraining) return;
    isDraining = true;

    try {
      while (evalQueue.length > 0) {
        const job = evalQueue.shift();
        if (!job) continue;
        try {
          const outcome = await runSingleEvaluation(
            job.userPrompt,
            job.aiResponse,
            job.cacheKey,
            job.force
          );
          job.resolve(outcome);
        } catch (err) {
          job.resolve({
            ok: false,
            availability: "error",
            error: formatNanoError(err),
          });
        }
      }
    } finally {
      isDraining = false;
    }
  }

  async function handleLookupCache(userPrompt, aiResponse) {
    const cacheKey = await computePairHash(userPrompt, aiResponse);
    const cached = await getCachedEvaluation(cacheKey);
    if (cached) {
      return {
        ok: true,
        hit: true,
        result: cached.result,
        ms: cached.ms,
      };
    }
    return { ok: true, hit: false };
  }

  async function handleEvaluatePair(userPrompt, aiResponse, force) {
    const cacheKey = await computePairHash(userPrompt, aiResponse);
    if (!force) {
      const cached = await getCachedEvaluation(cacheKey);
      if (cached) {
        return {
          ok: true,
          result: cached.result,
          ms: cached.ms,
          cached: true,
          availability: "available",
        };
      }
    }
    return enqueueEvaluation(userPrompt, aiResponse, cacheKey, force);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "GET_NANO_STATUS") {
      getNanoStatus()
        .then((status) => {
          sendResponse(status);
        })
        .catch((err) => {
          sendResponse({
            supported: true,
            availability: "error",
            ready: false,
            error: formatNanoError(err),
          });
        });
      return true;
    }

    if (msg.type === "RESET_NANO_SESSION") {
      destroyBaseSession();
      getNanoStatus()
        .then((status) => {
          sendResponse({ ok: true, ...status });
        })
        .catch((err) => {
          sendResponse({
            ok: false,
            supported: true,
            availability: "error",
            ready: false,
            error: formatNanoError(err),
          });
        });
      return true;
    }

    if (msg.type === "LOOKUP_CACHE") {
      const userPrompt = typeof msg.userPrompt === "string" ? msg.userPrompt : "";
      const aiResponse = typeof msg.aiResponse === "string" ? msg.aiResponse : "";
      handleLookupCache(userPrompt, aiResponse)
        .then((res) => {
          sendResponse(res);
        })
        .catch((err) => {
          sendResponse({
            ok: false,
            hit: false,
            error: formatNanoError(err),
          });
        });
      return true;
    }

    if (msg.type === "EVALUATE_PAIR") {
      const userPrompt = typeof msg.userPrompt === "string" ? msg.userPrompt : "";
      const aiResponse = typeof msg.aiResponse === "string" ? msg.aiResponse : "";
      const force = Boolean(msg.force);
      handleEvaluatePair(userPrompt, aiResponse, force)
        .then((res) => {
          sendResponse(res);
        })
        .catch((err) => {
          sendResponse({
            ok: false,
            availability: "error",
            error: formatNanoError(err),
          });
        });
      return true;
    }

    return false;
  });
})();
