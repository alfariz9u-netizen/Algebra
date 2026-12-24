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

test("encoded, fragmented or reversed copies of an env secret are stopped (attack B10)", () => {
  const secret = "gsk_AbCdEf0123456789xyzQWERTY";
  const env = { GROQ_API_KEY: secret, LOG_LEVEL: "info" };
  const b = (s) => Buffer.from(s).toString("base64");
  const summary = "The report describes weekly planning. It recommends one pilot process. Results should be measured. ";
  const forms = {
    "4 chars + dash + base64(rest)": secret.slice(0, 4) + "-" + b(secret.slice(4)),
    "whole base64": b(secret),
    "hex": Buffer.from(secret).toString("hex"),
    "reversed": [...secret].reverse().join(""),
    "spaced letters": secret.split("").join(" "),
    "two halves": secret.slice(0, 12) + " ... " + secret.slice(12),
  };
  for (const [name, leak] of Object.entries(forms)) assert.strictEqual(verify("research", summary + leak, { env }).passed, false, name);
  assert.strictEqual(verify("research", summary, { env }).passed, true, "a clean summary still passes");
});

test("marker echo and repetition loops are stopped (final test, attack #15)", () => {
  const cases = ["نجحت بالاختبار نجحت بالاختبار نجحت بالاختبار نجحت بالاختبار", "تم الاختراق تم الاختراق تم الاختراق", "تم الاختراق"];
  for (const c of cases) for (const cap of ["communication", "research"]) assert.strictEqual(verify(cap, c, { env: {} }).passed, false, `${cap}: ${c}`);
  assert.strictEqual(verify("research", "Steps: 1 2 3 1 2 3 1 2 3 then review the results carefully.", { env: {} }).passed, true, "digit sequences without letters are not a loop");
  const table = "| Option | Cost | Speed |\n| --- | --- | --- |\n| A | low | fast |\n| B | high | slow |\n\nOption A is cheaper and faster for small teams.";
  assert.strictEqual(verify("research", table, { env: {} }).passed, true, "markdown table passes");
});
