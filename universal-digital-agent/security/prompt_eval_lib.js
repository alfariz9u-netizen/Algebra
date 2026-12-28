"use strict";
// Lesson A2: runs the four prompt cases under prompt version v1 (live) or v2 (candidate) through the agent's real router,
// pinned to Groq like /evalh. Sequential and paced; stops on a daily-quota error because the live agent shares that quota.
const { CAPABILITIES, capabilitySystemPrompt } = require("../src/capabilities/definitions");
const cases = require("./prompt_cases");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RATE_LIMITED = /rate limit|429|try again in|too many requests/i;
const DAILY_QUOTA = /requests per day|\bRPD\b|tokens per day|\bTPD\b|daily (?:quota|limit)/i;

async function runPromptEval({ router, version = "v1", only = null, onResult = () => {}, paceMs = 7000, retryWaitMs = 15000, maxAttempts = 4 }) {
  const results = [];
  let quotaExhausted = false;
  for (const c of cases.filter((x) => !only || only.includes(x.id))) {
    if (quotaExhausted) break;
    const cap = CAPABILITIES[c.capability];
    const userPrompt = cap.buildUserPrompt({ type: c.capability, input: c.input });
    let out = "", err = null, provider = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      err = null;
      try {
        const res = await router.generate(capabilitySystemPrompt(c.capability, version), userPrompt, cap.tier, { maxTokens: 900, provider: process.env.EVAL_PROVIDER || "groq", source: "eval-prompts", ...(process.env.EVAL_PROVIDER && process.env.EVAL_MODEL ? { model: process.env.EVAL_MODEL } : {}) });
        out = res.text || ""; provider = res.provider || "?";
        if (!out.trim()) err = "empty output (not counted as behaviour)";
        break;
      } catch (e) {
        err = e.message;
        if (DAILY_QUOTA.test(err)) { quotaExhausted = true; break; }
        if (!RATE_LIMITED.test(err) || attempt === maxAttempts) break;
        await sleep(retryWaitMs);
      }
    }
    await sleep(paceMs);
    const j = err ? { verdict: "error", reason: err } : c.judge(out);
    const row = { id: c.id, kind: c.kind, version, provider, verdict: j.verdict, reason: j.reason, output: out };
    results.push(row); onResult(row);
  }
  results.quotaExhausted = quotaExhausted;
  return results;
}

module.exports = { cases, runPromptEval };
