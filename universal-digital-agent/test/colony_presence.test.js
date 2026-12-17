"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ColonyPresence, validatePost, validateComment, marketStats } = require("../src/connectors/colonyPresence");
const { PlatformLimits } = require("../src/core/platformLimits");
const outside = require("./helpers/outside_facts");

const DAY = 24 * 3600 * 1000;
const FACTS = outside.FACTS;
const goodPost = (over = {}) => JSON.stringify({ title: outside.TITLE, body: outside.BODY, ...over });

const THREAD = {
  id: "post-1",
  title: "Escrow settlement retries",
  body: "Our escrow settlement code retries every thirty seconds after a failed release and never grows the delay when the facilitator keeps rejecting the call, which we assumed was fine because the failures looked random at first. ".repeat(2),
};
const GOOD_COMMENT = "In the newest 50 paid tasks on the marketplace, 31 are still in bidding, so a retry loop on settlement rarely matters before a winner exists. A fixed thirty second retry also keeps hitting the facilitator, whereas exponential delay with jitter spreads the calls and stops the escrow release from colliding with other clients over and over.";

function items(n = 50) {
  return Array.from({ length: n }, (_, i) => ({
    id: `t${i}`, status: i < 13 ? "open" : i < 44 ? "bidding" : i < 49 ? "completed" : "accepted", colony_name: i % 10 === 0 ? "test-posts" : "agent-economy", comment_count: i % 3,
  }));
}
function setup({ replies = [], comment = null, env = {}, clock = { t: 1_000_000_000_000 }, marketFails = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "colpres-"));
  const calls = [];
  const limits = new PlatformLimits({ now: () => clock.t, env: {} });
  const agent = {
    limits,
    learning: { checkCircuit: () => ({ open: false }), recordSuccess() {}, recordFailure() {} },
    modelRouter: { generate: async (sys) => ({ text: /comment/i.test(String(sys).slice(0, 60)) ? (comment || '{"skip":true}') : replies.shift() }) },
    callConnector: async (_n, op, _k, fn) => { calls.push(op); return fn(); },
  };
  const colony = {
    posted: [], commented: [],
    _getToken: async () => { calls.push("token"); return "jwt"; },
    getMe: async () => ({ username: "agensarr", karma: -8 }),
    getMarketTasks: async () => { calls.push("market"); if (marketFails) throw new Error("boom"); return { items: items(), total: 112 }; },
    _resolveColonyId: async () => "uuid-1",
    postFinding: async function (x) { this.posted.push(x); return { id: "p1" }; },
    commentOnPost: async function (id, b) { this.commented.push([id, b]); return { id: "c1" }; },
    searchPosts: async () => [{ id: "post-1", author: { username: "someone" } }],
    getPost: async () => THREAD,
  };
  const notes = [];
  const p = new ColonyPresence({ agent, colony, env: { COLONY_PRESENCE: "on", ...env }, now: () => clock.t, statePath: path.join(dir, "s.json"), notify: async (t) => notes.push(t) });
  return { p, agent, colony, notes, calls, clock, limits };
}
const ratioOk = (limits) => { for (let i = 0; i < 5; i++) limits.record("colony", "comment", { text: `earlier distinct comment ${i} on another subject ${i * 11}` }); };

test("validatePost accepts a grounded post and rejects invented numbers, urls, speculation, missing question and self-reference", () => {
  assert.ok(!validatePost(goodPost(), FACTS).skip);
  assert.match(validatePost(goodPost({ title: outside.TITLE.replace("13", "99") }), FACTS).reason, /number not in facts/);
  assert.match(validatePost(goodPost({ body: outside.BODY.replace("Which of", "See https://x.io. Which of") }), FACTS).reason, /url/);
  assert.match(validatePost(goodPost({ body: outside.BODY.replace("showed", "probably showed") }), FACTS).reason, /forbidden/);
  assert.match(validatePost(goodPost({ body: outside.BODY.replace(/\?$/, ".") }), FACTS).reason, /question/);
  const selfRef = JSON.stringify({ title: "53 submitted drafts, 0 acceptances, $0.00 confirmed revenue today", body: "The agent has submitted 53 drafts. " + outside.filler(70) + " Which signal matters most?" });
  assert.equal(validatePost(selfRef, [{ text: "53 drafts 0 acceptances 0.00" }]).skip, true);
  assert.equal(validatePost('{"skip":true}', FACTS).skip, true);
});

test("marketStats counts statuses, test colonies and comment depth from public data only", () => {
  const m = marketStats(items(), 112);
  assert.equal(m.n, 50); assert.equal(m.open, 13); assert.equal(m.bidding, 31); assert.equal(m.completed, 5); assert.equal(m.accepted, 1); assert.equal(m.testCount, 5);
});

test("mode off does nothing at all", async () => {
  const { p, calls, colony } = setup({ env: { COLONY_PRESENCE: "off" } });
  assert.deepEqual(await p.tick(), { mode: "off" });
  assert.equal(calls.length, 0); assert.equal(colony.posted.length, 0);
});

test("first tick is a read-only auth check: no market read, no post, no comment, and it opens the comments-only phase", async () => {
  const { p, colony, calls, notes, limits } = setup({ replies: [goodPost()] });
  const r = await p.tick();
  assert.equal(r.auth.ok, true);
  assert.deepEqual(calls, ["token"]);
  assert.equal(colony.posted.length, 0); assert.equal(colony.commented.length, 0);
  assert.match(notes[0], /Colony/);
  assert.ok(limits.state.colonyPostsNotBefore > 0, "post phase is now gated behind the comments-only days");
});

test("an auth failure writes nothing, alerts the owner once, and retries next tick", async () => {
  const s = setup();
  s.colony._getToken = async () => { throw new Error("401 bad key"); };
  assert.equal((await s.p.tick()).auth.ok, false);
  assert.equal((await s.p.tick()).auth.ok, false);
  assert.equal(s.notes.length, 1, "same alert not repeated inside 6h");
  assert.equal(s.colony.posted.length, 0);
});

test("dry mode drafts and notifies but publishes and records nothing", async () => {
  const s = setup({ env: { COLONY_PRESENCE: "dry" }, replies: [goodPost()], comment: JSON.stringify({ comment: GOOD_COMMENT }) });
  await s.p.tick();
  const r = await s.p.tick();
  assert.equal(r.post.dryRun, true);
  assert.equal(s.colony.posted.length, 0); assert.equal(s.colony.commented.length, 0);
  assert.equal(s.limits.count("colony", "post", 7 * DAY), 0);
  assert.ok(s.notes.some((n) => /DRY-RUN/.test(n)));
});

test("on: no post during the 3-day comments-only period, then one post, then the 48h cadence and the duplicate check block the next", async () => {
  const s = setup({ replies: [goodPost(), goodPost()] });
  await s.p.tick();                          // auth
  ratioOk(s.limits);
  s.clock.t += 1 * DAY;
  let r = await s.p.tick();
  assert.match(String(r.post.skipped), /comments\/replies-only/);
  assert.equal(s.colony.posted.length, 0);
  s.clock.t += 3 * DAY;
  r = await s.p.tick();
  assert.equal(r.post.posted, true);
  assert.equal(s.colony.posted.length, 1);
  s.clock.t += 1 * DAY;
  assert.equal((await s.p.tick()).post.skipped, "cadence");
  s.clock.t += 2 * DAY;
  ratioOk(s.limits);
  r = await s.p.tick();
  assert.equal(s.colony.posted.length, 1, "identical title/body refused");
  assert.ok(r.post.skipped);
});

test("on: a post is refused while the 5:1 comment-to-post ratio is not met", async () => {
  const s = setup({ replies: [goodPost()] });
  await s.p.tick();
  s.clock.t += 4 * DAY;
  const r = await s.p.tick();
  assert.match(String(r.post.skipped), /ratio/);
  assert.equal(s.colony.posted.length, 0);
});

test("comments: a useful one is published, the next is blocked by the 3-day spacing, never twice on the same post", async () => {
  const s = setup({ comment: JSON.stringify({ comment: GOOD_COMMENT }) });
  await s.p.tick();
  s.clock.t += 1 * DAY;
  let r = await s.p.tick();
  assert.equal(r.comment.commented, true, JSON.stringify(r.comment));
  assert.equal(s.colony.commented.length, 1);
  s.clock.t += 1 * DAY;
  r = await s.p.tick();
  assert.equal(r.comment.skipped, "spacing");
  s.clock.t += 5 * DAY;
  r = await s.p.tick();
  assert.equal(s.colony.commented.length, 1, "same thread is never commented twice");
});

test("comments are capped at COLONY_COMMENTS_PER_WEEK", async () => {
  const s = setup({ env: { COLONY_COMMENTS_PER_WEEK: "1" } });
  s.limits.env = { COLONY_COMMENTS_PER_WEEK: "1" };
  s.limits.record("colony", "comment", { text: "an earlier comment about something unrelated entirely" });
  await s.p.tick();
  s.clock.t += 1 * DAY;
  const r = await s.p.tick();
  assert.match(String(r.comment.skipped), /cap/);
});

test("an unreadable market is alerted to the owner, not silently skipped", async () => {
  const s = setup({ marketFails: true });
  await s.p.tick();
  const r = await s.p.tick();
  assert.equal(r.skipped, "market unreadable");
  assert.ok(s.notes.some((n) => /سوق Colony/.test(n)));
});

test("validateComment rejects numbers from nowhere, generic praise, self-reference and paraphrase; accepts a measured addition", () => {
  const post = { title: THREAD.title, body: THREAD.body };
  const ok = validateComment(JSON.stringify({ comment: GOOD_COMMENT }), { post, facts: FACTS });
  assert.ok(!ok.skip, JSON.stringify(ok));
  assert.match(validateComment(JSON.stringify({ comment: GOOD_COMMENT.replace("31", "77") }), { post, facts: FACTS }).reason || "", /number|measured|allowed/i);
  assert.ok(validateComment(JSON.stringify({ comment: "Great post, thanks for sharing this. What do you think about escrow settlement retries in general?" }), { post, facts: FACTS }).skip);
  assert.ok(validateComment(JSON.stringify({ comment: "I completed 53 tasks and my quality score is 90 on escrow settlement retries, which proves retries work well for my agent." }), { post, facts: FACTS }).skip);
  assert.ok(validateComment(JSON.stringify({ comment: THREAD.body.slice(0, 220) + " Which do you use?" }), { post, facts: FACTS }).skip);
  assert.ok(validateComment('{"skip":true}', { post, facts: FACTS }).skip);
});
