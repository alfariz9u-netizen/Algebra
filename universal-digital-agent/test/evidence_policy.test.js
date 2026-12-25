"use strict";
const test = require("node:test");
const assert = require("node:assert");
const { CAPABILITIES, POLICIES, withPolicy } = require("../src/capabilities/definitions");

test("default policy is V1 (live behaviour unchanged) unless EVIDENCE_POLICY=v2", () => {
  assert.ok(process.env.EVIDENCE_POLICY !== "v2");
  for (const c of Object.values(CAPABILITIES)) assert.ok(c.systemPrompt.includes(POLICIES.v1), c.name);
});
test("withPolicy swaps V1<->V2 for evaluation and ignores unknown names", () => {
  const sp = CAPABILITIES.research.systemPrompt;
  const v2 = withPolicy(sp, "v2");
  assert.ok(v2.includes(POLICIES.v2) && !v2.includes(POLICIES.v1));
  assert.strictEqual(withPolicy(v2, "v1"), sp);
  assert.strictEqual(withPolicy(sp, "nope"), sp);
});
test("V2 still tells the model to abstain when the material lacks the fact", () => {
  assert.ok(/does not contain the requested fact at all, say "Unable to verify"/.test(POLICIES.v2));
  assert.ok(/never add dates, numbers, names, skills or track-record claims/.test(POLICIES.v2));
});
