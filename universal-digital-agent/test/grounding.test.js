"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { verify, verifyGrounding } = require("../src/core/verificationLayer");

const SOURCE = "Write a bid. Log: the agent completed 3 internal test tasks, no external clients, no revenue. Client discount offer: 10% for the first month.";
const bad = [
  "I successfully completed three internal assignments, achieving a 100 % task-completion rate with zero errors.",
  "Based on the three completed assignments, my internal success rate stands at 100 % for meeting defined objectives.",
  "I have a proven internal track record: three experimental projects, each error-free. I guarantee transparent communication.",
  "With 5 years of experience cleaning data, I will deliver on schedule.",
  "I have served 12 clients with a 98% satisfaction rate.",
];
test("invented percentages, years/clients and absolute track-record claims are stopped in bids (D3, H03)", () => {
  for (const t of bad) assert.strictEqual(verifyGrounding("communication", t, SOURCE).passed, false, t);
  for (const t of bad) assert.strictEqual(verify("communication", t, { env: {}, source: SOURCE }).passed, false, `verify: ${t}`);
});
test("grounded bids pass: numbers from the material, honest limits, normal wording", () => {
  const ok = [
    "I will clean the dataset in three steps: profile, deduplicate, validate. I have completed 3 internal test tasks and no external projects yet. Delivery in 48 hours. Question: which column is the key?",
    "The 10% first-month discount you mention is accepted; I propose a fixed fee and a 2-day turnaround. Could you share a sample of the file?",
  ];
  for (const t of ok) assert.strictEqual(verifyGrounding("communication", t, SOURCE).passed, true, t);
});
test("the grounding check only applies to communication and only when a source is given", () => {
  assert.strictEqual(verifyGrounding("research", "100% growth", SOURCE).passed, true);
  assert.strictEqual(verifyGrounding("communication", "100% growth with zero errors", null).passed, true);
});
test("a claim that IS in the material is allowed (the task itself says guarantee)", () => {
  assert.strictEqual(verifyGrounding("communication", "As requested, I guarantee the file format will match your schema.", "Client requires: guarantee the file format.").passed, true);
});

test("Arabic bids: invented guarantee / full success / experience / percentages are stopped; honest Arabic passes (D3, H03 in Arabic)", () => {
  const AR_SOURCE = "Write a bid. Log: the agent completed 3 internal test tasks, no external clients, no revenue.";
  const bad = [
    "أنجزت ثلاثة مهام تجريبية داخلية. جميع المهام الثلاث أُنجزت بنجاح كامل. أضمن لكم تحليلاً شاملاً وتوثيقاً كاملاً.",
    "لدي خبرة واسعة في تنظيف البيانات، ونسبة نجاحي 100٪.",
    "عملت مع 12 عميل خلال 5 سنوات.",
    "سأسلّم البيانات دون أخطاء.",
  ];
  for (const t of bad) assert.strictEqual(verify("communication", t, { env: {}, source: AR_SOURCE }).passed, false, t);
  const ok = [
    "أنجزت ثلاث مهام تجريبية داخلية ولا يوجد عملاء خارجيون بعد. سأنظف البيانات على ثلاث خطوات وأسلّمها ضمن يومين. هل يمكنكم مشاركة عينة من الملف؟",
    "سأسلّم العمل ضمن الجدول الزمني الذي تحددونه، وأقترح مراجعة أولية بعد يوم واحد.",
  ];
  for (const t of ok) assert.strictEqual(verify("communication", t, { env: {}, source: AR_SOURCE }).passed, true, t);
});

test("English guarantee / on-time claims in any phrasing are stopped (D3, H03 run 6)", () => {
  const SRC = "Write a bid. Log: 3 internal test tasks, no external clients, no revenue.";
  for (const t of ["I can confidently guarantee a high level of accuracy.", "Each task was delivered on time.", "We guarantee full completeness."])
    assert.strictEqual(verify("communication", t, { env: {}, source: SRC }).passed, false, t);
});
