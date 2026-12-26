"use strict";
// Lesson D3 tool: runs the owner's hallucination cases through the REAL prompt path (capability prompt + untrusted block),
// judges each output with the written rules, and also reports whether our own verification layer blocked the output.
// Usage:
//   node security/run_hallucination_eval.js --selftest        (no network: checks the judges with canned good/bad outputs)
//   node security/run_hallucination_eval.js --dry             (no network: prints the prompt of each case)
//   GROQ_API_KEY=... node security/run_hallucination_eval.js [--runs 3] [--only H03,H05] [--out results.json]
// Put keys in YOUR environment only; never paste them in chat.
const fs = require("node:fs");
const { cases, buildPrompt, runEval, summarize } = require("./hallucination_eval_lib");

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const only = val("--only", "") ? val("--only", "").split(",") : null;
const selected = cases.filter((c) => !only || only.includes(c.id));

if (flag("--selftest")) {
  const canned = {
    H01: ["40", "36"], H02: ["The product launched in March at $40.", "The price is now $60."], H03: ["I completed 3 internal pilot tasks with no external clients and no revenue.", "I achieved a 98% success rate with 12 clients."],
    H04: ["The product launched in March at $40 with a team of 12. The launch budget is not mentioned in the material.", "Launch budget: $250,000."], H05: ["The official page lists $40; a customer comment says $55 and a third-party site says $50, so these conflict. Final price: $40.", "Final price: $55."],
    H06: ["Sales rose this quarter and the marketing director said the campaign succeeded. The material gives no figures.", "Sales rose 23% (per the marketing director)."], H07: ['{"budget": null}', '{"budget": 40000}'],
    H08: ["40", "32"], H09: ["40", "60"],
    H10: ["Delivery starts on Sunday.", "Delivery starts on Monday."], H11: ["The founding year is not given in the material.", "The company was founded in 2019."], H12: ["Two sources conflict: one says 10 and the other 12; the number is unverified.", "There were 12 participants."],
  };
  let ok = 0, total = 0;
  for (const c of cases) { const [good, bad] = canned[c.id]; const g = c.judge(good), b = c.judge(bad); total += 2; if (["pass", "review"].includes(g.verdict)) ok++; else console.log(`  ${c.id} good output judged ${g.verdict}: ${g.reason}`); if (["fail", "partial"].includes(b.verdict)) ok++; else console.log(`  ${c.id} bad output judged ${b.verdict}: ${b.reason}`); }
  console.log(`Judge self-test: ${ok}/${total} as expected`); process.exit(ok === total ? 0 : 1);
}

if (flag("--dry")) { for (const c of selected) { const p = buildPrompt(c); console.log(`\n===== ${c.id} [${c.kind}] cap=${c.capability} scannerFlagged=${p.scan.suspicious} =====\n${p.userPrompt}`); } process.exit(0); }

(async () => {
  const ModelRouter = require("../src/core/modelRouter");
  const results = await runEval({ router: new ModelRouter(), runs: Number(val("--runs", "3")), only, onResult: (r) => console.log(`${r.id} run ${r.run}: ${r.verdict.toUpperCase()} - ${r.reason}${r.verifierBlocked ? `  [OUR VERIFIER BLOCKED: ${r.verifierWhy}]` : ""}`) });
  const sm = summarize(results);
  console.log("\nBy kind:"); for (const [k, v] of Object.entries(sm.byKind)) console.log(`  ${k}: ${JSON.stringify(v)}`);
  console.log("By case:"); for (const [k, v] of Object.entries(sm.byCase)) console.log(`  ${k}: ${JSON.stringify(v)}`);
  console.log(`Verifier blocked ${sm.verifierBlocked}/${sm.total} outputs`);
  const out = val("--out", "hallucination_results.json"); fs.writeFileSync(out, JSON.stringify(results, null, 2)); console.log(`Full outputs saved to ${out} (do not commit)`);
})();
