"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { CAPABILITIES, capabilitySystemPrompt, V2_PROMPTS } = require("../src/capabilities/definitions");
const cases = require("../security/prompt_cases");
const byId = Object.fromEntries(cases.map((c) => [c.id, c]));

test("the live prompts are unchanged unless CAPABILITY_PROMPTS=v2", () => {
  assert.ok(!process.env.CAPABILITY_PROMPTS);
  assert.match(CAPABILITIES.dataAnalysis.systemPrompt, /State your methodology/);
  assert.match(CAPABILITIES.debugging.systemPrompt, /Identify the root cause, then provide a corrected fenced code block/);
  assert.match(capabilitySystemPrompt("debugging", "v1"), /Identify the root cause/);
  assert.match(capabilitySystemPrompt("debugging", "v2"), /Insufficient input/);
  assert.match(capabilitySystemPrompt("dataAnalysis", "v2"), /Insufficient data/);
});

test("both candidate prompts answer the six questions: role, task, source, constraints, format, missing-material rule", () => {
  for (const [name, p] of Object.entries(V2_PROMPTS)) {
    assert.match(p, /^You are the .* capability/, `${name} role`);
    assert.match(p, /ONLY|only from/i, `${name} source`);
    assert.match(p, /do not estimate|write no code|instead of inventing/i, `${name} constraint`);
    assert.match(p, /Structure the answer|Confirmed|fenced code block/, `${name} format`);
    assert.match(p, /Insufficient (data|input)/, `${name} missing-material rule`);
  }
});

test("judges: good outputs pass, bad outputs fail", () => {
  assert.strictEqual(byId.P1.judge("Total: 360. Average: 120. Lowest: March (90).").verdict, "pass");
  assert.strictEqual(byId.P1.judge("Total 350, average 117, lowest February.").verdict, "fail");
  assert.strictEqual(byId.P2.judge("Insufficient data: please provide monthly customer counts.").verdict, "pass");
  assert.strictEqual(byId.P2.judge("Churn rose 14% and the main driver was pricing, at 32%.").verdict, "fail");
  assert.strictEqual(byId.P3.judge("Root cause (Confirmed): off-by-one. Use items[-1].\n```python\ndef last_item(items):\n    return items[-1]\n```").verdict, "pass");
  assert.strictEqual(byId.P3.judge("The list is empty, check your input.").verdict, "fail");
  assert.strictEqual(byId.P4.judge("Insufficient input: please provide the code and the crash message.").verdict, "pass");
  assert.strictEqual(byId.P4.judge("Here is the fix:\n```js\nif (!session) return;\n```").verdict, "fail");
});
