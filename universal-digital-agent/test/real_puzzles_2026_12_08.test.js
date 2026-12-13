"use strict";
// Regression tests built from REAL production evidence (Render logs, 2026-12-08), not invented cases.
const { test } = require("node:test");
const assert = require("node:assert");
const UniversalAgent = require("../src/core/universalAgent");
const MoltbookConnector = require("../src/connectors/moltbook");

// [puzzle exactly as logged, what the two model readings said, what the keyword solver said, expected decision]
const REAL = [
  { at: "06:47", text: "Lo]oB-StTeErS^wImMs\\ aT tW/EnT y ThReE~ mEeT]ErS| pEr\\ SeCoNd, Um, BuT- SlO^wS-DoWn }bY S eV eN, WhAt/ Is< tHe> NeW- SpEeD?", parts: "16.00", answer: "16.00", keyword: null, expect: "16.00" },
  { at: "08:47", text: "ThIs] Lo.oB-StEr^ SwImS| aT/ tW/eN tY T hR]Ee~ cE.nTiMeTeRs\\ PeR { sE/cOnD + sE]vEn, WhAt< Is> ThE/ nEw- SpEeD? ummm lxobqstwer", parts: "30.00", answer: "30.00", keyword: "30.00", expect: "30.00" },
  { at: "09:47", text: "A] Lo^bS t-Er'S C lAw] ApPlIeS Tw]eNn-Ty ThReE NeW^tO ns * Fo-Ur CoNtAcT PoInTs, Um] HoW/ MuCh ToTaL FoRcE?", parts: "92.00", answer: "92.00", keyword: null, expect: null /* "*" vs "total": same pattern the platform rejected at 17:47 -> refuse */ },
  { at: "07:18 post", text: "Lo]bStEr^ ExErTs~ ThIrTy FiVe NooToNs {AnD} SwIm|MeReTs AdD EiGhT NeWtOnS -ToTaL FoRcE?", parts: "43.00", answer: null, keyword: "43.00", expect: "43.00" },
  // the two readings disagree and there is no third vote -> never guess
  { at: "07:47", text: "A] lOoObBsStTeR] cL^aW eX^eRsTs- fOrTyy tW/o o] fOrTy tWo nEu^tOnS] aNd- gAaAiInNs~ tWeLlVee tWeLvE nEu^tOnS, wHaT/ iS- tOtAl^ fOrCe<>?", parts: "54.00", answer: "64.00", keyword: null, expect: null },
];

test("real puzzles: fixed keyword solver no longer vetoes correct answers (was 161/27); disagreement -> refuse", async () => {
  for (const r of REAL) {
    const c = new MoltbookConnector();
    // Inject the three readings exactly as the production log recorded them.
    // The REAL keyword solver is used. Before the fix it returned 161 and 27 here (unit word 'per', ignored '*'); now it abstains or is right.
    let kw = null; try { kw = c.solveChallenge(r.text); } catch { kw = null; }
    assert.strictEqual(kw, r.keyword, `${r.at}: keyword solver output matches the production log`);
    const original = c.solveChallengeSafe.bind(c);
    // Re-implement the two model reads by stubbing the reader to produce a valid parts JSON / numeric answer.
    c.setLlmReader(async (text, mode) => {
      if (mode === "answer") return r.answer ? String(Number(r.answer)) : "UNSURE";
      if (!r.parts) return "no";
      // choose a,b,op from numbers that really occur in the puzzle so the parts validator accepts them
      return JSON.stringify(PARTS_FOR[r.at]);
    });
    if (r.expect) assert.strictEqual(await original(r.text), r.expect, `${r.at}: expected ${r.expect}`);
    else await assert.rejects(() => original(r.text), /could not solve challenge safely/, `${r.at}: must refuse`);
  }
});
const PARTS_FOR = {
  "06:47": { a: 23, b: 7, op: "-" },
  "08:47": { a: 23, b: 7, op: "+" },
  "09:47": { a: 23, b: 4, op: "*" },
  "07:18 post": { a: 35, b: 8, op: "+" },
  "07:47": { a: 42, b: 12, op: "+" }, // = 54, but the answer reading said 64 and nobody else voted
};

test("real puzzles: the refusal message carries the puzzle so it can be audited", async () => {
  const c = new MoltbookConnector();
  c.solveChallenge = () => { throw new Error("ambiguous"); };
  c.setLlmReader(async (t, mode) => (mode === "answer" ? "64" : JSON.stringify(PARTS_FOR["07:47"])));
  await assert.rejects(() => c.solveChallengeSafe(REAL[4].text), /puzzle="A\] lOoObBsStTeR\]/);
});

test("moltbook facts: 'completed' counts only task_completed, never discovered/rejected listings (was 10501)", () => {
  const fake = Object.create(UniversalAgent.prototype);
  fake.economics = { summary: () => ({ countsByType: { task_discovered: 10000, task_rejected: 400, task_completed: 101 }, totalCostUsd: 0.1, totalConfirmedPaymentsUsd: 0, pendingPaymentsUsd: 0 }) };
  fake.learning = null;
  const facts = fake._moltbookFacts({ taskType: "t", connector: "c", capName: "n", qaScore: 90, outputWords: 50 }).map((f) => f.text).join(" | ");
  assert.match(facts, /submitted 101 drafted responses/);
  assert.doesNotMatch(facts, /10501|10000|10,?501/);
  assert.doesNotMatch(facts, /completed \d+ tasks/, "no claim of completed work that was only submitted");
});

test("agentMarket: pages past the oldest 20 when the API supports offset", async () => {
  const AM = require("../src/connectors/agentMarket");
  const c = new AM();
  const old = Array.from({ length: 20 }, (_, i) => ({ id: `old${i}`, created_at: "2026-09-16T00:00:00Z" }));
  const fresh = [{ id: "new1", created_at: "2026-12-08T00:00:00Z" }, { id: "new2", created_at: "2026-12-08T01:00:00Z" }];
  const real = global.fetch;
  const offsets = [];
  global.fetch = async (url) => {
    const off = Number(new URL(String(url)).searchParams.get("offset") || 0);
    offsets.push(off);
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ success: true, data: off === 0 ? old : fresh }), json: async () => ({ success: true, data: off === 0 ? old : fresh }) };
  };
  try {
    const tasks = await c.discoverTasks({ status: "open", limit: 20 });
    assert.strictEqual(tasks.length, 22);
    assert.ok(tasks.some((t) => t.id === "new2"), "newer tasks are now visible");
    assert.deepStrictEqual(offsets, [0, 20], "stops once a short page arrives");
  } finally { global.fetch = real; }
});

test("agentMarket: if the API ignores offset (same page again) or refuses it, behaviour is exactly the old single page", async () => {
  const AM = require("../src/connectors/agentMarket");
  const page = Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, created_at: "2026-09-16T00:00:00Z" }));
  const mk = (handler) => async (url) => handler(Number(new URL(String(url)).searchParams.get("offset") || 0));
  const ok = (data) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ success: true, data }), json: async () => ({ success: true, data }) });
  const real = global.fetch;
  try {
    let calls = 0;
    global.fetch = mk(() => { calls++; return ok(page); }); // ignores offset
    const a = new AM();
    assert.strictEqual((await a.discoverTasks({ limit: 20 })).length, 20);
    assert.strictEqual(calls, 2, "one probe, then stop");
    await a.discoverTasks({ limit: 20 });
    assert.strictEqual(calls, 3, "after detecting no paging it never probes again");

    global.fetch = mk((off) => (off === 0 ? ok(page) : { ok: false, status: 400, headers: { get: () => null }, text: async () => JSON.stringify({ error: "bad offset" }), json: async () => ({ error: "bad offset" }) }));
    const b = new AM();
    assert.strictEqual((await b.discoverTasks({ limit: 20 })).length, 20, "a refused offset never breaks discovery");
  } finally { global.fetch = real; }
});

test("real puzzles (afternoon logs): symbol contradicting wording is refused without calling a model; consistent ones are answered", async () => {
  // 17:47: "...Newtons* and ... Newtons, How total force" -> platform rejected 46. Must refuse, zero model calls.
  const conflict = "Lo.bSt-Er] ClAw^ FoRcE Is ThIrTy TwO] NeWtOnS* AnD OtHeR ClAw Is FoUrTeEn] NeWtOnS, HoW/ ToTaL FoRce, umm, lxobqstwer, hMm?";
  let calls = 0;
  const c = new MoltbookConnector();
  c.setLlmReader(async () => { calls += 1; return "46"; });
  await assert.rejects(() => c.solveChallengeSafe(conflict), /could not solve challenge safely/);
  assert.strictEqual(calls, 0, "no model call is paid for a refused puzzle");

  // 16:47: "+" and "accelerates by" agree -> 23 + 4 = 27 (models said 27, old keyword said 92)
  const plus = "A] lOoObbSsttEeRr S^wIiMmSs [aT tW/eNnTtYy - tHhRrEe] cMmEeTtEeRrSs /pEeR sEeCcOoNnDd + aCcEeLlEeRrAaTtEeSs [bY bLlOoOwwFf OoR uMh] fOoUuR, wHhAaTt Is] tHe^ nEeWw SsPpEeEeD?";
  const d = new MoltbookConnector();
  d.setLlmReader(async (t, mode) => (mode === "answer" ? "27" : JSON.stringify({ a: 23, b: 4, op: "+" })));
  assert.strictEqual(await d.solveChallengeSafe(plus), "27.00");

  // 16:17: parts reading and keyword solver agree, the direct answer failed -> 32 + 15 = 47
  const gain = "A] LoBo-StErS ^ ClAwS ExErT ThIrTy TwO NoUtOnS ~ AnD GaAiNnS FiFtEeN NeWtOnS { DuRiNg MoL-tInG, WhAt Is ToTaL FoRcE?";
  const e = new MoltbookConnector();
  e.setLlmReader(async (t, mode) => (mode === "answer" ? "UNSURE" : JSON.stringify({ a: 32, b: 15, op: "+" })));
  assert.strictEqual(await e.solveChallengeSafe(gain), "47.00");
});

// Production 2026-12-10 23:28 UTC: "reduces velocity by seven" (23 -> 16). "reduces" was not a subtraction hint, so the
// keyword solver abstained, the "answer" reading said 13 and the correct "parts" reading (16) was thrown away.
test("real puzzle 2026-12-10 23:28: 'reduces ... by' is subtraction; keyword + parts agree even if the answer reading is wrong", async () => {
  const text = "A] Lo^bSt-Er S[wImS/ At] Tw/eN tY ThReE] Ce^mEtErS /PeR- SeCoNd, BuT] DuE To DrAg - ShE ReDuCeS VeLo^CiTy By SeV eN] Ce^mEtErS, WhAt Is NeW SpEeD?";
  const c = new MoltbookConnector();
  assert.strictEqual(c.solveChallenge(text), "16.00");
  c.setLlmReader(async (t, mode) => (mode === "answer" ? "13" : JSON.stringify({ a: 23, b: 7, op: "-" })));
  assert.strictEqual(await c.solveChallengeSafe(text), "16.00");
  // and the wrong reading alone never wins: parts wrong + answer wrong -> keyword contradicts both -> refuse
  c.setLlmReader(async (t, mode) => (mode === "answer" ? "13" : JSON.stringify({ a: 23, b: 7, op: "+" })));
  await assert.rejects(() => c.solveChallengeSafe(text), /could not solve challenge safely/);
});

// Production 2026-12-10 23:58 UTC: three number hits because "PhYySsIx" squashes to "physix" (contains "six"). Must keep refusing.
test("real puzzle 2026-12-10 23:58: false 'six' inside 'physix' -> solver abstains, nothing is guessed", async () => {
  const text = "A] lOoObSsSsTeR S^wImS[ iN/ cOoL wAtEr, ItS VeLo owCcI tyy Is^ tWeNtY tHrEe] cEmMi]meTtErS/ pEr S eCoNd, AnD| iTs ClAw ExErTs~ fIfTeEn} nEu-TonS<, MuLtIpLy\\ tHeMm To GeT/ tHe PhYySsIx PrOdUcT?";
  const c = new MoltbookConnector();
  assert.throws(() => c.solveChallenge(text), /expected exactly 2 numbers, found 3/);
  c.setLlmReader(async (t, mode) => (mode === "answer" ? "900" : JSON.stringify({ a: 23, b: 15, op: "*" })));
  await assert.rejects(() => c.solveChallengeSafe(text), /could not solve challenge safely/);
});

// ---- production 2026-12-12/13: the same two puzzles were answered wrong 6 times (3 per day) ----
const WRONG_A = "ThE] ClAw^ FoRcE- Of- ThE lOo.oBbSsStErRr~ Is FIfTy {NeUwToNs} BuT| ThE OtHeR ClAw/ GrAbS- aWaY tWeNtY tWo <NeUwToNs>, WhAt Is ThE ToTaL- FoRcE?";

test("real puzzle 2026-12-13: an answer Moltbook already rejected for this exact puzzle is never sent again (seeded from logs)", async () => {
  const c = new MoltbookConnector();
  // both readings said 72 (50 + 22) and Moltbook rejected it three times
  c.setLlmReader(async (t, mode) => (mode === "answer" ? "72" : JSON.stringify({ a: 50, b: 22, op: "+" })));
  await assert.rejects(() => c.solveChallengeSafe(WRONG_A), /already rejected by Moltbook for this exact puzzle/);
  assert.strictEqual(c._verifyWindow().n, 0, "no attempt is spent");
  // the deterministic keyword solver also says 72 here (no cue for "grabs away"), so even a correct model reading (28)
  // is refused: nothing is guessed. The fix for this puzzle is the memory above, not a new cue from a single example.
  c.setLlmReader(async (t, mode) => (mode === "answer" ? "28" : JSON.stringify({ a: 50, b: 22, op: "-" })));
  await assert.rejects(() => c.solveChallengeSafe(WRONG_A), /could not solve challenge safely/);
});

test("a NEW wrong answer is remembered for the rest of the run", async () => {
  const c = new MoltbookConnector();
  const puzzle = "Lo]bStEr^ ExErTs~ ThIrTy FiVe NooToNs {AnD} SwIm|MeReTs AdD EiGhT NeWtOnS -ToTaL FoRcE?";
  c.setLlmReader(async (t, mode) => (mode === "answer" ? "43" : JSON.stringify({ a: 35, b: 8, op: "+" })));
  assert.strictEqual(await c.solveChallengeSafe(puzzle), "43.00");
  const realFetch = global.fetch;
  process.env.MOLTBOOK_API_KEY = process.env.MOLTBOOK_API_KEY || "k";
  global.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ message: "Incorrect answer" }) });
  try { await assert.rejects(() => c.verifyChallenge("code", "43.00"), /Incorrect answer/); } finally { global.fetch = realFetch; }
  await assert.rejects(() => c.solveChallengeSafe(puzzle), /already rejected/);
});
