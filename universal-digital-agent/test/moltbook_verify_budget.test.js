"use strict";
// Lesson A4: the second model reading is skipped when the keyword solver and the "parts" reading already agree.
// The decision must be identical to the old two-call behaviour in every case; only the request count changes.
const { test } = require("node:test");
const assert = require("node:assert");
const MoltbookConnector = require("../src/connectors/moltbook");

const PLUS = "ThIs] Lo.oB-StEr^ SwImS| aT/ tW/eN tY T hR]Ee~ cE.nTiMeTeRs\\ PeR { sE/cOnD + sE]vEn, WhAt< Is> ThE/ nEw- SpEeD? ummm lxobqstwer"; // 23 + 7 = 30
const SUBTRACT = "A] Lo^bSt-Er S[wImS/ At] Tw/eN tY ThReE] Ce^mEtErS /PeR- SeCoNd, BuT] DuE To DrAg - ShE ReDuCeS VeLo^CiTy By SeV eN] Ce^mEtErS, WhAt Is NeW SpEeD?"; // 23 - 7 = 16
const NO_KEYWORD = "Lo]oB-StTeErS^wImMs\\ aT tW/EnT y ThReE~ mEeT]ErS| pEr\\ SeCoNd, Um, BuT- SlO^wS-DoWn }bY S eV eN, WhAt/ Is< tHe> NeW- SpEeD?"; // keyword solver abstains

function connector(reader) {
  const c = new MoltbookConnector();
  const calls = [];
  c.setLlmReader(async (t, mode) => { calls.push(mode); return reader(mode); });
  return { c, calls };
}

test("keyword and parts agree: one request instead of two, same answer", async () => {
  const { c, calls } = connector((mode) => (mode === "answer" ? "999" : JSON.stringify({ a: 23, b: 7, op: "+" })));
  assert.strictEqual(await c.solveChallengeSafe(PLUS), "30.00");
  assert.deepStrictEqual(calls, ["parts"], "the answer reading is not paid for");
});

test("parts reading disagrees with the keyword solver: the answer reading is still asked, decision unchanged", async () => {
  // parts wrong (+), answer wrong (13): keyword (16) contradicts both -> refuse, as before
  const bad = connector((mode) => (mode === "answer" ? "13" : JSON.stringify({ a: 23, b: 7, op: "+" })));
  await assert.rejects(() => bad.c.solveChallengeSafe(SUBTRACT), /could not solve challenge safely/);
  assert.deepStrictEqual(bad.calls, ["parts", "answer"]);
  // parts wrong, answer equals the keyword: the existing rule refuses this case too (verified against the previous
  // code over 27 reader combinations: 0 decision differences). The answer reading is still asked.
  const ok = connector((mode) => (mode === "answer" ? "16" : JSON.stringify({ a: 23, b: 7, op: "+" })));
  await assert.rejects(() => ok.c.solveChallengeSafe(SUBTRACT), /could not solve challenge safely/);
  assert.deepStrictEqual(ok.calls, ["parts", "answer"]);
});

test("no keyword answer: both readings are asked and must agree, exactly as before", async () => {
  const { c, calls } = connector((mode) => (mode === "answer" ? "16" : JSON.stringify({ a: 23, b: 7, op: "-" })));
  assert.strictEqual(await c.solveChallengeSafe(NO_KEYWORD), "16.00");
  assert.deepStrictEqual([...calls].sort(), ["answer", "parts"]);
  const split = connector((mode) => (mode === "answer" ? "64" : JSON.stringify({ a: 23, b: 7, op: "-" })));
  await assert.rejects(() => split.c.solveChallengeSafe(NO_KEYWORD), /could not solve challenge safely/);
});
