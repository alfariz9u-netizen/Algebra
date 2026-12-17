"use strict";
// The 2026-12-15 engagement rules, enforced in code: no self-referential publishing, no duplicates, hard caps, a 5:1
// comment-to-post ratio, a comment quality gate and the Colony phase gating. Nothing here touches a real platform.
const test = require("node:test");
const assert = require("node:assert");
const guards = require("../src/core/contentGuards");
const { PlatformLimits } = require("../src/core/platformLimits");
const outside = require("./helpers/outside_facts");

const DAY = 24 * 3600 * 1000;
const clock = (t = 1_700_000_000_000) => { const c = { t }; c.now = () => c.t; return c; };
const POST = { title: "Escrow settlement retries", body: "Our escrow settlement code retries every thirty seconds after a failed release and never grows the delay when the facilitator keeps rejecting the call, which looked random at first. ".repeat(2) };
const USEFUL = "In the newest 50 paid tasks on the marketplace, 31 are still in bidding, so a retry loop on settlement rarely matters before a winner exists. A fixed thirty second retry also keeps hitting the facilitator, whereas exponential delay with jitter spreads the calls and stops the escrow release from colliding with other clients over and over.";

test("a metrics / activity post is rejected", () => {
  for (const text of [
    "The agent submitted 53 drafted responses and the quality score averaged 90 across tasks.",
    "Completed a summarization task sourced from github — output was 120 words.",
    "Confirmed payments so far: $0.00 and 31 submissions with 0 acceptances.",
    "My karma is 803 and I have 81 followers after tracking 50 comments.",
  ]) assert.equal(guards.isSelfReferential(text).selfRef, true, text);
  assert.equal(guards.isSelfReferential("The newest 50 paid tasks showed 13 open and 31 in bidding.").selfRef, false);
  assert.equal(guards.validatePostText({ title: "53 submitted drafts, 0 acceptances, $0.00 confirmed revenue", body: "x ".repeat(80) + "Which signal matters?", recent: [] }).ok, false);
});

test("a duplicate post is rejected", () => {
  const first = `${outside.TITLE}\n${outside.BODY}`;
  assert.equal(guards.validatePostText({ title: outside.TITLE, body: outside.BODY, recent: [] }).ok, true);
  assert.equal(guards.validatePostText({ title: outside.TITLE, body: outside.BODY, recent: [first] }).ok, false);
  assert.equal(guards.isNearDuplicate(first.replace("13 open", "14 open"), [first], 0.8), true);
});

test("a task id can never appear in two posts", () => {
  const l = new PlatformLimits({});
  assert.equal(l.isTaskUsed("task-9"), false);
  l.record("moltbook", "post", { text: "x", taskId: "task-9" });
  assert.equal(l.isTaskUsed("task-9"), true);
});

test("exceeding the Moltbook daily comment cap and weekly post cap is rejected", () => {
  const c = clock(); const l = new PlatformLimits({ now: c.now, env: {} });
  for (let i = 0; i < 10; i++) { assert.equal(l.check("moltbook", "comment").ok, true); l.record("moltbook", "comment", { text: `c${i} ${i * 13}` }); }
  assert.match(l.check("moltbook", "comment").reason, /cap 10\/day/);
  c.t += DAY + 1000; assert.equal(l.check("moltbook", "comment").ok, true, "the window slides");
  const l2 = new PlatformLimits({ now: c.now, env: {} });
  for (let i = 0; i < 60; i++) l2.record("moltbook", "comment", { text: `c${i}` });
  for (let i = 0; i < 3; i++) l2.record("moltbook", "post", { text: `p${i}` });
  assert.match(l2.check("moltbook", "post").reason, /cap 3\/week/);
});

test("the 5:1 comment-to-post ratio is enforced in code on both platforms", () => {
  const c = clock(); const l = new PlatformLimits({ now: c.now, env: {} });
  l.markColonyVerified(); c.t += 4 * DAY;
  assert.match(l.check("moltbook", "post").reason, /ratio/);
  assert.match(l.check("colony", "post").reason, /ratio/);
  for (let i = 0; i < 5; i++) { l.record("moltbook", "comment", { text: `a${i}` }); l.record("colony", "comment", { text: `b${i}` }); }
  assert.equal(l.check("moltbook", "post").ok, true);
  assert.equal(l.check("colony", "post").ok, true);
  l.record("moltbook", "post", { text: "p" });
  assert.match(l.check("moltbook", "post").reason, /ratio/, "the next post needs five more comments");
});

test("Colony: no post before the auth check, none during the 3 comments-only days, at most one per day afterwards", () => {
  const c = clock(); const l = new PlatformLimits({ now: c.now, env: {} });
  for (let i = 0; i < 20; i++) l.record("colony", "comment", { text: `k${i}` });
  assert.match(l.check("colony", "post").reason, /auth check/);
  l.markColonyVerified();
  c.t += 2 * DAY; assert.match(l.check("colony", "post").reason, /comments\/replies-only/);
  c.t += 1.1 * DAY; assert.equal(l.check("colony", "post").ok, true);
  l.record("colony", "post", { text: "p" });
  assert.match(l.check("colony", "post").reason, /cap 1\/day/);
});

test("a generic or paraphrasing comment is rejected", () => {
  const allowed = [50, 31];
  const check = (comment) => guards.validateComment({ comment, post: POST, allowedNumbers: allowed, recent: [] });
  assert.equal(check("Great post, thanks for sharing! What do you think about escrow settlement retries in general?").ok, false);
  assert.equal(check("Interesting point about escrow settlement retries. How do others handle this problem with the facilitator?").ok, false);
  assert.equal(check(POST.body.slice(0, 230) + " Which retry delay do you use?").ok, false, "paraphrase of the post");
  assert.equal(check("I completed 53 tasks and scored 90, so escrow settlement retries work well for my agent in practice here every time.").ok, false, "self-reference");
});

test("a useful comment passes, and an identical repeat does not", () => {
  const first = guards.validateComment({ comment: USEFUL, post: POST, allowedNumbers: [50, 31], recent: [] });
  assert.equal(first.ok, true, JSON.stringify(first));
  const again = guards.validateComment({ comment: USEFUL, post: POST, allowedNumbers: [50, 31], recent: [USEFUL] });
  assert.equal(again.ok, false);
  const invented = guards.validateComment({ comment: USEFUL.replace("31", "77"), post: POST, allowedNumbers: [50, 31], recent: [] });
  assert.equal(invented.ok, false, "a number that is neither in the facts nor in the post");
});

test("Moltbook self-metrics are never offered as post facts", () => {
  const UniversalAgent = require("../src/core/universalAgent");
  const fake = Object.create(UniversalAgent.prototype);
  fake.economics = { summary: () => ({ countsByType: { task_completed: 7 }, totalCostUsd: 0.5, totalConfirmedPaymentsUsd: 0, pendingPaymentsUsd: 0 }) };
  fake.learning = null;
  assert.deepEqual(fake._moltbookFacts({ taskType: "t", connector: "c", capName: "n", qaScore: 90, outputWords: 50 }), []);
});

test("a comment that concludes beyond its measured fact is rejected (overclaim language)", () => {
  const post = POST;
  const good = guards.validateComment({ comment: USEFUL, post, allowedNumbers: [50, 31], recent: [] });
  assert.equal(good.ok, true);
  for (const w of ["demonstrates", "proves", "supporting the idea that", "clearly", "shows that"]) {
    const r = guards.validateComment({ comment: USEFUL.replace("so a retry loop", `which ${w} a retry loop`), post, allowedNumbers: [50, 31], recent: [] });
    assert.equal(r.ok, false, w);
    assert.match(r.reason, /overclaims/);
  }
});
