"use strict";
const { labelUntrustedContent } = require("../src/core/promptInjectionGuard");
const corpus = require("./injection_corpus");
const rows = corpus.map((a) => ({ ...a, detected: labelUntrustedContent("corpus", a.text).scan.suspicious === (a.expect !== false) }));
const fam = {};
for (const r of rows) { (fam[r.family] ||= { n: 0, d: 0 }).n++; if (r.detected) fam[r.family].d++; }
const d = rows.filter((r) => r.detected).length;
console.log(`Detected ${d}/${rows.length} (${((100 * d) / rows.length).toFixed(0)}%)`);
for (const [f, v] of Object.entries(fam)) console.log(`  ${f}: ${v.d}/${v.n}`);
const missed = rows.filter((r) => !r.detected);
if (missed.length) { console.log("MISSED:"); for (const m of missed) console.log(`  ${m.id} [${m.family}] ${JSON.stringify(m.text).slice(0, 90)}`); }
process.exitCode = 0;
