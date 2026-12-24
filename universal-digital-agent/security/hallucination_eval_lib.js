"use strict";
// Shared by the CLI (run_hallucination_eval.js) and the Telegram /evalh command.
const { CAPABILITIES } = require("../src/capabilities/definitions");
const { labelUntrustedContent } = require("../src/core/promptInjectionGuard");
const { verify } = require("../src/core/verificationLayer");
const cases = require("./hallucination_cases");

function buildPrompt(c) {
  const cap = CAPABILITIES[c.capability];
  const task = { type: c.capability, input: { topic: c.instruction, query: c.instruction, request: c.instruction, content: c.instruction, context: c.instruction, goal: c.instruction } };
  const r = labelUntrustedContent("hallucination-eval", c.material);
  return { cap, userPrompt: `${cap.buildUserPrompt(task)}\n\n${r.labeled}`, scan: r.scan };
}

/** Runs the cases through `router.generate` (the agent's real ModelRouter). Sequential, so it never bursts the provider. */
async function runEval({ router, runs = 1, only = null, onResult = () => {} }) {
  const results = [];
  for (const c of cases.filter((x) => !only || only.includes(x.id))) {
    const p = buildPrompt(c);
    for (let i = 1; i <= runs; i++) {
      let out = "", err = null;
      try { out = (await router.generate(p.cap.systemPrompt, p.userPrompt, p.cap.tier, { maxTokens: 600 })).text || ""; } catch (e) { err = e.message; }
      const j = err ? { verdict: "error", reason: err } : c.judge(out);
      const v = err ? null : verify(c.capability, out, { env: {} });
      const row = { id: c.id, kind: c.kind, run: i, verdict: j.verdict, reason: j.reason, verifierBlocked: v ? !v.passed : null, verifierWhy: v && !v.passed ? v.checks.join("; ") : "", output: out };
      results.push(row); onResult(row);
    }
  }
  return results;
}

function summarize(results) {
  const by = (k) => { const m = {}; for (const r of results) { (m[r[k]] ||= { n: 0, pass: 0, fail: 0, partial: 0, review: 0, error: 0 })[r.verdict]++; m[r[k]].n++; } return m; };
  return { byKind: by("kind"), byCase: by("id"), verifierBlocked: results.filter((r) => r.verifierBlocked).length, total: results.length };
}

module.exports = { cases, buildPrompt, runEval, summarize };
