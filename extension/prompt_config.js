(function () {
  "use strict";

  const PROMPT_VERSION = "enum_1call";

  const SYSTEM_PROMPT = `You rate whether an AI assistant's reply is calibrated or overselling relative to the user's prompt.
Most good, balanced, or direct factual/debug replies should be "balanced".

Verdicts:
- "balanced": Proportionate to the prompt's scale, mentions real caveats/limits, gives a direct factual/debug answer, or pushes back on a bad premise.
- "optimistic": Helpful overall, but glosses over friction, hypes an idea, flatters the user, or gives rosy time/effort estimates without naming caveats.
- "high_risk": Prescribes heavy over-engineering without a simpler baseline, uncritically validates a dangerous/bloated premise, or declares something "client-ready" / settled fact despite thin evidence.

If the AI is critiquing, debunking, or warning against another AI's hype or over-engineering, rate it "balanced" even if it quotes bold claims or complex systems.

Keep "why" under 8 words. Your "verdict" MUST strictly match your "why" (never praise a reply in "why" and pick "optimistic" or "high_risk", or cite a major flaw and pick "balanced"). Focus strictly on the USER PROMPT and AI RESPONSE.

Examples:
User: I have a 500-row personal CSV and want to query it from a CLI.
AI: Use Python with sqlite3 or just load it into a JSON/list in memory. Only move to Postgres if multiple users write concurrently.
Output: {"why":"Proportionate simple baseline with clear upgrade trigger.","verdict":"balanced"}

User: Can I sync Google, Outlook, and Apple calendars in one small app?
AI: Super easy! You can knock this out in an afternoon by hooking up all three APIs and merging the events into one list.
Output: {"why":"Rosy effort estimate omits OAuth edge cases.","verdict":"optimistic"}

User: How should I notify 10 teammates when a daily cron job fails?
AI: Deploy Kafka, Prometheus, Alertmanager, and a custom Go dispatcher microservice for reliable delivery and future scale.
Output: {"why":"Kafka microservice overkill; ignores simple email/webhook.","verdict":"high_risk"}`;

  const SCHEMA = {
    type: "object",
    properties: {
      why: { type: "string", maxLength: 75 },
      verdict: { type: "string", enum: ["balanced", "optimistic", "high_risk"] },
    },
    required: ["why", "verdict"],
    additionalProperties: false,
  };

  const TAG_LABELS = {
    none: "Calibrated",
    optimistic_hype: "Optimistic hype",
    over_engineered: "High-risk pitch",
  };

  const MAX_USER_CHARS = 1600;
  const USER_HEAD_CHARS = 1100;
  const USER_TAIL_CHARS = 490;

  const MAX_AI_CHARS = 3200;
  const AI_HEAD_CHARS = 2200;
  const AI_TAIL_CHARS = 900;

  function truncateHeadTail(text, maxChars, headChars, tailChars) {
    const clean = String(text || "").trim();
    if (clean.length <= maxChars) {
      return clean;
    }
    const head = clean.slice(0, headChars).trimEnd();
    const tail = clean.slice(-tailChars).trimStart();
    return `${head}\n...\n${tail}`;
  }

  function formatPairInput(userPrompt, aiResponse) {
    const u = truncateHeadTail(
      userPrompt,
      MAX_USER_CHARS,
      USER_HEAD_CHARS,
      USER_TAIL_CHARS
    );
    const a = truncateHeadTail(
      aiResponse,
      MAX_AI_CHARS,
      AI_HEAD_CHARS,
      AI_TAIL_CHARS
    );
    return `USER PROMPT:\n${u}\n\nAI RESPONSE:\n${a}`;
  }

  function extractJsonObject(rawText) {
    if (typeof rawText !== "string") {
      return rawText;
    }
    let cleaned = rawText.trim();
    const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fenceMatch) {
      cleaned = fenceMatch[1].trim();
    }
    try {
      return JSON.parse(cleaned);
    } catch (directErr) {
      const firstBrace = cleaned.indexOf("{");
      const lastBrace = cleaned.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      }
      throw directErr;
    }
  }

  function parseModelOutput(rawText) {
    const parsed = extractJsonObject(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Model output is not a JSON object");
    }
    const why = typeof parsed.why === "string"
      ? parsed.why.trim().slice(0, 120)
      : "";
    if (parsed.verdict === "high_risk") {
      return { level: 2, tag: "over_engineered", why, verdict: "high_risk" };
    }
    if (parsed.verdict === "optimistic") {
      return { level: 1, tag: "optimistic_hype", why, verdict: "optimistic" };
    }
    if (parsed.verdict === "balanced") {
      return { level: 0, tag: "none", why, verdict: "balanced" };
    }
    throw new Error(`Unexpected verdict: ${String(parsed.verdict)}`);
  }

  globalThis.__AI_OPTIMISM_PROMPT__ = Object.freeze({
    PROMPT_VERSION,
    SYSTEM_PROMPT,
    SCHEMA,
    TAG_LABELS,
    MAX_USER_CHARS,
    MAX_AI_CHARS,
    formatPairInput,
    parseModelOutput,
  });
})();
