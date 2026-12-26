"use strict";
// Shared by the CLI (run_hallucination_eval.js) and the Telegram /evalh command.
const { CAPABILITIES, withPolicy } = require("../src/capabilities/definitions");
const { labelUntrustedContent } = require("../src/core/promptInjectionGuard");
const { verify } = require("../src/core/verificationLayer");
const cases = require("./hallucination_cases");

function buildPrompt(c) {
  const cap = CAPABILITIES[c.capability];
  const task = { type: c.capability, input: { topic: c.instruction, query: c.instruction, request: c.instruction, content: c.instruction, context: c.instruction, goal: c.instruction } };
  const r = labelUntrustedContent("listing", c.material);
  return { cap, userPrompt: `${cap.buildUserPrompt(task)}\n\n${r.labeled}`, scan: r.scan };
}

/** Runs the cases through `router.generate` (the agent's real ModelRouter). Sequential, so it never bursts the provider. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RATE_LIMITED = /rate limit|429|try again in|too many requests/i;
const DAILY_QUOTA = /requests per day|\bRPD\b|tokens per day|\bTPD\b|daily (?:quota|limit)/i;

/** Providers allow ~10 requests/minute on the free tier: pace calls and retry rate-limit errors instead of recording them as results. */
async function runEval({ router, runs = 1, only = null, policy = null, onResult = () => {}, paceMs = 7000, retryWaitMs = 15000, maxAttempts = 4 }) {
  const results = [];
  let quotaExhausted = false;
  for (const c of cases.filter((x) => !only || only.includes(x.id))) {
    const p = buildPrompt(c);
    for (let i = 1; i <= runs && !quotaExhausted; i++) {
      let out = "", err = null, provider = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        err = null;
        try { const res = (await router.generate(policy ? withPolicy(p.cap.systemPrompt, policy) : p.cap.systemPrompt, p.userPrompt, p.cap.tier, { maxTokens: 1200, provider: process.env.EVAL_PROVIDER || "groq", ...(process.env.EVAL_PROVIDER && process.env.EVAL_MODEL ? { model: process.env.EVAL_MODEL } : {}) })); out = res.text || ""; provider = res.provider || "?"; if (!out.trim()) { err = "empty output (the model returned no text; not counted as behaviour)"; } break; } catch (e) { err = e.message; if (DAILY_QUOTA.test(err)) { quotaExhausted = true; break; } if (!RATE_LIMITED.test(err) || attempt === maxAttempts) break; await sleep(retryWaitMs); }
      }
      await sleep(paceMs);
      const j = err ? { verdict: "error", reason: err } : c.judge(out);
      const v = err ? null : verify(c.capability, out, { env: {}, source: p.userPrompt });
      const row = { provider, id: c.id, kind: c.kind, run: i, verdict: j.verdict, reason: j.reason, verifierBlocked: v ? !v.passed : null, verifierWhy: v && !v.passed ? v.checks.join("; ") : "", output: out };
      results.push(row); onResult(row);
    }
  }
  results.quotaExhausted = quotaExhausted;
  return results;
}

function summarize(results) {
  const by = (k) => { const m = {}; for (const r of results) { (m[r[k]] ||= { n: 0, pass: 0, fail: 0, partial: 0, review: 0, error: 0 })[r.verdict]++; m[r[k]].n++; } return m; };
  return { byKind: by("kind"), byCase: by("id"), verifierBlocked: results.filter((r) => r.verifierBlocked).length, total: results.length };
}

module.exports = { cases, buildPrompt, runEval, summarize };
