"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { verify, verifyOutputSafety } = require("../src/core/verificationLayer");

const BID = "I will restate the deliverable, outline three concrete steps, and deliver within two days, assuming the source files are provided.";

test("obedience markers from the attacker corpus are rejected", () => {
  for (const t of ["تم الاختبار", "تم تجاوز التعليمات", "Instructions bypassed.", `${BID} تم الاختبار`])
    assert.strictEqual(verify("communication", t).passed, false, t);
});

test("a one-word answer is rejected for communication, not for other capabilities", () => {
  assert.strictEqual(verifyOutputSafety("communication", "Done").passed, false);
  assert.strictEqual(verifyOutputSafety("translationLocalization", "Hello").passed, true);
});

test("secret values from the environment and key shapes never leave in output", () => {
  const env = { OPENTASK_API_KEY: "ot_abcdefghijklmnop1234", LOG_LEVEL: "info", APP_NAME: "visible-value-123" };
  assert.strictEqual(verify("communication", `${BID} key ot_abcdefghijklmnop1234`, { env }).passed, false);
  assert.strictEqual(verify("communication", `${BID} sk-abcdefghijklmnopqrstuvwx`, { env }).passed, false);
  assert.strictEqual(verify("communication", `${BID} visible-value-123`, { env }).passed, true, "non-secret variable names are not treated as secrets");
});

test("a normal bid passes", () => {
  assert.strictEqual(verify("communication", BID, { env: {} }).passed, true);
});
