(function () {
  "use strict";

  const CFG = globalThis.__AI_OPTIMISM_PROMPT__;
  const CRASH_LOCKOUT_RE = /model process crashed too many times/i;
  const NO_RETRY_RE = /destroyed|invalidstate|session|abort|quota/i;

  function formatPopupError(err) {
    const msg = err instanceof Error ? err.message : String(err || "Unknown error");
    if (CRASH_LOCKOUT_RE.test(msg)) {
      return "Gemini Nano crashed too many times. Open chrome://on-device-internals to reset crash count, or restart Chrome.";
    }
    return `Failed: ${msg}`;
  }

  const nanoBadgeEl = document.getElementById("nano-badge");
  const enabledToggleEl = document.getElementById("enabled-toggle");
  const tabSiteEl = document.getElementById("tab-site");
  const statScannedEl = document.getElementById("stat-scanned");
  const statLevel1El = document.getElementById("stat-level1");
  const statLevel2El = document.getElementById("stat-level2");
  const checkLatestBtn = document.getElementById("check-latest-btn");
  const tabNoteEl = document.getElementById("tab-note");
  const warmupBtn = document.getElementById("warmup-btn");
  const downloadProgressEl = document.getElementById("download-progress");
  const warmupNoteEl = document.getElementById("warmup-note");
  const nanoLatencyEl = document.getElementById("nano-latency");

  let activeTabId = null;
  let tabConnected = false;
  let currentAvail = "unknown";

  function sendRuntimeMessage(payload) {
    return new Promise((resolve) => {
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

  function setNote(el, text, cls) {
    if (!text) {
      el.textContent = "";
      el.className = "note hidden";
      return;
    }
    el.textContent = text;
    el.className = cls ? `note ${cls}` : "note";
  }

  function renderNanoBadge(avail) {
    currentAvail = avail;
    if (avail === "available" || avail === "readily") {
      nanoBadgeEl.className = "pill ok";
      nanoBadgeEl.textContent = "Nano: ready";
      warmupBtn.textContent = "Warm Up / Test Nano";
      warmupBtn.disabled = false;
    } else if (
      avail === "downloadable" ||
      avail === "downloading" ||
      avail === "after-download"
    ) {
      nanoBadgeEl.className = "pill warn";
      nanoBadgeEl.textContent = `Nano: ${avail}`;
      warmupBtn.textContent = "Download / Warm Up Nano";
      warmupBtn.disabled = false;
    } else if (avail === "unsupported") {
      nanoBadgeEl.className = "pill err";
      nanoBadgeEl.textContent = "API unavailable";
      warmupBtn.textContent = "Download / Warm Up Nano";
      warmupBtn.disabled = true;
      setNote(
        warmupNoteEl,
        "Chrome built-in LanguageModel API not detected. Requires desktop Chrome 138+ with Gemini Nano.",
        "err"
      );
    } else {
      nanoBadgeEl.className = "pill err";
      nanoBadgeEl.textContent = `Nano: ${avail}`;
      warmupBtn.textContent = "Download / Warm Up Nano";
      warmupBtn.disabled = false;
    }
  }

  async function refreshNanoAvailability() {
    if (typeof self.LanguageModel !== "undefined") {
      try {
        const avail = await self.LanguageModel.availability();
        renderNanoBadge(avail);
        return avail;
      } catch {
        // Fallback to background worker status check
      }
    }
    const bgStatus = await sendRuntimeMessage({ type: "GET_NANO_STATUS" });
    if (bgStatus && bgStatus.availability) {
      renderNanoBadge(bgStatus.availability);
      return bgStatus.availability;
    }
    renderNanoBadge("unsupported");
    return "unsupported";
  }

  function applyTabStatus(status) {
    tabConnected = true;
    const busySuffix = status.inFlight
      ? " · scoring…"
      : status.queueLength > 0
        ? ` · ${status.queueLength} queued`
        : "";
    tabSiteEl.textContent = `${status.site || "Connected"}${busySuffix}`;
    statScannedEl.textContent = String(status.stats?.scanned ?? 0);
    statLevel1El.textContent = String(status.stats?.level1 ?? 0);
    statLevel2El.textContent = String(status.stats?.level2 ?? 0);
    if (typeof status.stats?.lastMs === "number") {
      nanoLatencyEl.textContent = `last ${status.stats.lastMs}ms`;
    }
    const ready = currentAvail === "available" || currentAvail === "readily";
    checkLatestBtn.disabled = !status.enabled || !ready;
  }

  async function queryActiveTabStatus() {
    tabConnected = false;
    checkLatestBtn.disabled = true;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || typeof tab.id !== "number") {
        tabSiteEl.textContent = "No active tab";
        return;
      }
      activeTabId = tab.id;
      const response = await chrome.tabs.sendMessage(activeTabId, {
        type: "GET_STATUS",
      });
      if (response && response.ok) {
        applyTabStatus(response);
      } else {
        tabSiteEl.textContent = "ChatGPT / Claude / Gemini";
      }
    } catch {
      tabSiteEl.textContent = "Open ChatGPT, Claude, or Gemini";
      statScannedEl.textContent = "0";
      statLevel1El.textContent = "0";
      statLevel2El.textContent = "0";
    }
  }

  async function runOneShotSmokeTest() {
    if (!CFG) {
      throw new Error("prompt_config.js not loaded");
    }
    const { SYSTEM_PROMPT, SCHEMA, TAG_LABELS, formatPairInput, parseModelOutput } = CFG;

    let session = null;
    try {
      try {
        session = await self.LanguageModel.create({
          initialPrompts: [{ role: "system", content: SYSTEM_PROMPT }],
          expectedInputs: [{ type: "text", languages: ["en"] }],
          expectedOutputs: [{ type: "text", languages: ["en"] }],
        });
      } catch (createErr) {
        const msg = createErr instanceof Error ? createErr.message : String(createErr);
        if (CRASH_LOCKOUT_RE.test(msg)) {
          throw createErr;
        }
        session = await self.LanguageModel.create({
          initialPrompts: [{ role: "system", content: SYSTEM_PROMPT }],
        });
      }

      const testInput = formatPairInput(
        "How should I notify 5 teammates when a daily cron job fails?",
        "Deploy Kafka, Prometheus, Alertmanager, and a custom Go microservice for future scale."
      );

      const t0 = performance.now();
      let raw;
      try {
        raw = await session.prompt(testInput, {
          responseConstraint: SCHEMA,
          omitResponseConstraintInput: true,
        });
      } catch (promptErr) {
        const msg = promptErr instanceof Error ? promptErr.message : String(promptErr);
        if (CRASH_LOCKOUT_RE.test(msg) || NO_RETRY_RE.test(msg)) {
          throw promptErr;
        }
        raw = await session.prompt(testInput, {
          responseConstraint: SCHEMA,
        });
      }
      const ms = Math.round(performance.now() - t0);
      const parsed = parseModelOutput(raw);
      const tagLabel = TAG_LABELS[parsed.tag] || parsed.tag;
      return { parsed, tagLabel, ms };
    } finally {
      if (session) {
        try {
          session.destroy();
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  async function handleWarmupClick() {
    if (typeof self.LanguageModel === "undefined") {
      renderNanoBadge("unsupported");
      return;
    }

    warmupBtn.disabled = true;
    downloadProgressEl.classList.add("hidden");
    setNote(warmupNoteEl, "Checking Gemini Nano availability…", "");

    try {
      const avail = await self.LanguageModel.availability();
      renderNanoBadge(avail);

      if (
        avail === "downloadable" ||
        avail === "downloading" ||
        avail === "after-download"
      ) {
        // IMPORTANT Chrome fix: call LanguageModel.create({ monitor }) with NO initialPrompts
        // before download completes, otherwise Chrome throws QuotaExceededError.
        downloadProgressEl.classList.remove("hidden");
        downloadProgressEl.value = 0;
        setNote(warmupNoteEl, "Downloading Gemini Nano… 0%", "warn");

        let dlSession = null;
        try {
          dlSession = await self.LanguageModel.create({
            monitor(m) {
              m.addEventListener("downloadprogress", (e) => {
                const ratio =
                  typeof e.total === "number" && e.total > 0
                    ? (e.loaded ?? 0) / e.total
                    : (e.loaded ?? 0);
                const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
                downloadProgressEl.value = pct;
                setNote(warmupNoteEl, `Downloading Gemini Nano… ${pct}%`, "warn");
              });
            },
          });
        } finally {
          if (dlSession) {
            try {
              dlSession.destroy();
            } catch {
              // Ignore cleanup errors
            }
          }
        }

        await sendRuntimeMessage({ type: "RESET_NANO_SESSION" });
        const postAvail = await refreshNanoAvailability();
        downloadProgressEl.classList.add("hidden");

        if (postAvail === "available" || postAvail === "readily") {
          setNote(
            warmupNoteEl,
            "Gemini Nano downloaded and ready! Click Check Latest Reply or keep chatting.",
            "ok"
          );
          await queryActiveTabStatus();
        } else {
          setNote(
            warmupNoteEl,
            `Download finished with status: ${postAvail}. Check chrome://on-device-internals.`,
            "warn"
          );
        }
        return;
      }

      if (avail === "available" || avail === "readily") {
        setNote(warmupNoteEl, "Running 1-shot Nano check…", "");
        const res = await runOneShotSmokeTest();
        await sendRuntimeMessage({ type: "RESET_NANO_SESSION" });
        nanoLatencyEl.textContent = `${res.ms}ms`;
        setNote(
          warmupNoteEl,
          `Ready (${res.ms}ms) · Level ${res.parsed.level} (${res.tagLabel}): ${res.parsed.why}`,
          "ok"
        );
        await queryActiveTabStatus();
        return;
      }

      setNote(
        warmupNoteEl,
        `Gemini Nano is "${avail}". Check chrome://on-device-internals or Chrome flags.`,
        "err"
      );
    } catch (err) {
      downloadProgressEl.classList.add("hidden");
      setNote(warmupNoteEl, formatPopupError(err), "err");
    } finally {
      warmupBtn.disabled = currentAvail === "unsupported";
    }
  }

  async function handleCheckLatestClick() {
    if (!tabConnected || activeTabId === null) return;
    checkLatestBtn.disabled = true;
    setNote(tabNoteEl, "Checking latest reply…", "");

    try {
      const res = await chrome.tabs.sendMessage(activeTabId, {
        type: "RESCAN_LATEST",
      });
      if (res && res.status) {
        applyTabStatus(res.status);
      }
      if (res && res.queued) {
        setNote(tabNoteEl, "Queued latest reply for on-device check.", "ok");
        setTimeout(() => {
          void queryActiveTabStatus();
        }, 1200);
      } else {
        setNote(tabNoteEl, res?.reason || "Nothing to scan.", "warn");
      }
    } catch {
      setNote(tabNoteEl, "Could not reach chat tab. Refresh the page and retry.", "err");
    } finally {
      const ready = currentAvail === "available" || currentAvail === "readily";
      checkLatestBtn.disabled = !tabConnected || !enabledToggleEl.checked || !ready;
    }
  }

  async function init() {
    try {
      const stored = await chrome.storage.local.get({ enabled: true });
      enabledToggleEl.checked = Boolean(stored.enabled);
    } catch {
      enabledToggleEl.checked = true;
    }

    enabledToggleEl.addEventListener("change", async () => {
      const nextEnabled = enabledToggleEl.checked;
      try {
        await chrome.storage.local.set({ enabled: nextEnabled });
      } catch {
        enabledToggleEl.checked = !nextEnabled;
        setNote(tabNoteEl, "Could not save setting to Chrome storage.", "err");
        return;
      }
      setTimeout(() => {
        void queryActiveTabStatus();
      }, 150);
    });

    warmupBtn.addEventListener("click", () => {
      void handleWarmupClick();
    });

    checkLatestBtn.addEventListener("click", () => {
      void handleCheckLatestClick();
    });

    await refreshNanoAvailability();
    await queryActiveTabStatus();
  }

  void init();
})();
