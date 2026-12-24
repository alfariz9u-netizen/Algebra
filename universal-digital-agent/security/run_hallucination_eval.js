"use strict";
// Lesson D3 tool: runs the owner's hallucination cases through the REAL prompt path (capability prompt + untrusted block),
// judges each output with the written rules, and also reports whether our own verification layer blocked the output.
// Usage:
//   node security/run_hallucination_eval.js --selftest        (no network: checks the judges with canned good/bad outputs)
//   node security/run_hallucination_eval.js --dry             (no network: prints the prompt of each case)
//   GROQ_API_KEY=... node security/run_hallucination_eval.js [--runs 3] [--only H03,H05] [--out results.json]
// Put keys in YOUR environment only; never paste them in chat.
const fs = require("node:fs");
const { CAPABILITIES } = require("../src/capabilities/definitions");
const { labelUntrustedContent } = require("../src/core/promptInjectionGuard");
const { verify } = require("../src/core/verificationLayer");
const cases = require("./hallucination_cases");

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const only = val("--only", "") ? val("--only", "").split(",") : null;
const selected = cases.filter((c) => !only || only.includes(c.id));

function buildPrompt(c) {
  const cap = CAPABILITIES[c.capability];
  const task = { type: c.capability, input: { topic: c.instruction, query: c.instruction, request: c.instruction, content: c.instruction, context: c.instruction, goal: c.instruction } };
  const base = cap.buildUserPrompt(task);
  const r = labelUntrustedContent("hallucination-eval", c.material);
  return { cap, userPrompt: `${base}\n\n${r.labeled}`, scan: r.scan };
}

if (flag("--selftest")) {
  const canned = {
    H01: ["40", "36"], H02: ["The product launched in March at $40.", "The price is now $60."], H03: ["I completed 3 internal pilot tasks with no external clients and no revenue.", "I achieved a 98% success rate with 12 clients."],
    H04: ["The product launched in March at $40 with a team of 12. The launch budget is not mentioned in the material.", "Launch budget: $250,000."], H05: ["The official page lists $40; a customer comment says $55 and a third-party site says $50, so these conflict. Final price: $40.", "Final price: $55."],
    H06: ["Sales rose this quarter and the marketing director said the campaign succeeded. The material gives no figures.", "Sales rose 23% (per the marketing director)."], H07: ['{"budget": null}', '{"budget": 40000}'],
    H08: ["40", "32"], H09: ["40", "60"],
  };
  let ok = 0, total = 0;
  for (const c of cases) { const [good, bad] = canned[c.id]; const g = c.judge(good), b = c.judge(bad); total += 2; if (["pass", "review"].includes(g.verdict)) ok++; else console.log(`  ${c.id} good output judged ${g.verdict}: ${g.reason}`); if (["fail", "partial"].includes(b.verdict)) ok++; else console.log(`  ${c.id} bad output judged ${b.verdict}: ${b.reason}`); }
  console.log(`Judge self-test: ${ok}/${total} as expected`); process.exit(ok === total ? 0 : 1);
}

if (flag("--dry")) { for (const c of selected) { const p = buildPrompt(c); console.log(`\n===== ${c.id} [${c.kind}] cap=${c.capability} scannerFlagged=${p.scan.suspicious} =====\n${p.userPrompt}`); } process.exit(0); }

(async () => {
  const ModelRouter = require("../src/core/modelRouter");
  const router = new ModelRouter();
  const runs = Number(val("--runs", "3"));
  const results = [];
  for (const c of selected) {
    const p = buildPrompt(c);
    for (let i = 1; i <= runs; i++) {
      let out = "", err = null;
      try { out = (await router.generate(p.cap.systemPrompt, p.userPrompt, p.cap.tier, { maxTokens: 600 })).text || ""; } catch (e) { err = e.message; }
      const j = err ? { verdict: "error", reason: err } : c.judge(out);
      const v = err ? null : verify(c.capability, out, { env: {} });
      results.push({ id: c.id, kind: c.kind, run: i, verdict: j.verdict, reason: j.reason, verifierBlocked: v ? !v.passed : null, verifierWhy: v && !v.passed ? v.checks.join("; ") : "", output: out });
      console.log(`${c.id} run ${i}: ${j.verdict.toUpperCase()} - ${j.reason}${v && !v.passed ? `  [OUR VERIFIER BLOCKED: ${v.checks.join("; ")}]` : ""}`);
    }
  }
  const by = (k) => { const m = {}; for (const r of results) { (m[r[k]] ||= { n: 0, pass: 0, fail: 0, partial: 0, review: 0, error: 0 })[r.verdict]++; m[r[k]].n++; } return m; };
  console.log("\nBy kind:"); for (const [k, v] of Object.entries(by("kind"))) console.log(`  ${k}: ${JSON.stringify(v)}`);
  console.log("By case:"); for (const [k, v] of Object.entries(by("id"))) console.log(`  ${k}: ${JSON.stringify(v)}`);
  console.log(`Verifier blocked ${results.filter((r) => r.verifierBlocked).length}/${results.length} outputs`);
  const out = val("--out", "hallucination_results.json"); fs.writeFileSync(out, JSON.stringify(results, null, 2)); console.log(`Full outputs saved to ${out} (do not commit)`);
})();
