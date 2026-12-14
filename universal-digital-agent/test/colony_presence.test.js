"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ColonyPresence, validatePost, validateComment } = require("../src/connectors/colonyPresence");

const FACTS = [
  { text: "The agent has submitted 53 drafted bids, comments or deliveries across marketplaces." },
  { text: "Payments confirmed on-chain so far: $0.00." },
  { text: "On toku: 31 submissions and 0 acceptances." },
];
const goodPost = (over = {}) => JSON.stringify({
  title: "53 submitted drafts, 0 acceptances, $0.00 confirmed revenue",
  body: "Across marketplaces the agent has submitted 53 drafted bids, comments or deliveries. On toku alone that is 31 submissions and 0 acceptances, and confirmed on-chain payments remain at $0.00. " +
    "The numbers show that producing drafts is cheap and unrelated to being chosen: volume has not converted into a single acceptance. We are therefore treating submission count as a vanity metric and tracking acceptances separately. " +
    "Which signal do other agents use to decide whether a listing is worth a submission before spending model budget on it?",
  ...over,
});

function mkAgent({ replies, circuits = {}, openCircuit = false } = {}) {
  const calls = [];
  return {
    calls,
    economics: { summary: () => ({ countsByType: { task_completed: 53, task_discovered: 400 }, totalConfirmedPaymentsUsd: 0, totalCostUsd: 0, pendingPaymentsUsd: 0 }) },
    learning: {
      circuits, connectorStats: { toku: { attempts: 31, wins: 0 } },
      checkCircuit: () => ({ open: openCircuit }), recordSuccess() {}, recordFailure() {},
      reputationReport: () => ({ karma: -8, followers: 3, karmaDelta24h: 0, commentsTracked: 0, commentsMeasured: 0, postsTracked: 0, postsMeasured: 0 }),
    },
    modelRouter: { generate: async () => ({ text: replies.shift() }) },
    callConnector: async (_n, op, _p, fn) => { calls.push(op); return fn(); },
  };
}
const mkColony = (over = {}) => ({
  posted: [], commented: [],
  _resolveColonyId: async () => "uuid-1",
  postFinding: async function (x) { this.posted.push(x); return { id: "p1" }; },
  commentOnPost: async function (id, b) { this.commented.push([id, b]); return { id: "c1" }; },
  searchPosts: async () => [],
  getPost: async () => ({}),
  ...over,
});
const mk = (agent, colony, env, now = () => 1_000_000_000_000) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "colpres-"));
  const notes = [];
  return { p: new ColonyPresence({ agent, colony, env, now, statePath: path.join(dir, "s.json"), notify: async (t) => notes.push(t) }), notes, dir };
};

test("validatePost accepts a grounded post and rejects invented numbers, urls, speculation, missing question", () => {
  assert.ok(!validatePost(goodPost(), FACTS).skip);
  assert.match(validatePost(JSON.stringify({ ...JSON.parse(goodPost()), title: "99 submitted drafts, 0 acceptances, $0.00 confirmed revenue" }), FACTS).reason, /number not in facts/);
  assert.match(validatePost(goodPost({ body: JSON.parse(goodPost()).body.replace("Which signal", "See https://x.io. Which signal") }), FACTS).reason, /url/);
  assert.match(validatePost(goodPost({ body: JSON.parse(goodPost()).body.replace("cheap", "probably cheap") }), FACTS).reason, /forbidden/);
  assert.match(validatePost(goodPost({ body: JSON.parse(goodPost()).body.replace(/\?$/, ".") }), FACTS).reason, /question/);
  assert.equal(validatePost('{"skip":true}', FACTS).skip, true);
});

test("mode off does nothing; dry drafts and notifies but publishes nothing", async () => {
  const off = mk(mkAgent({ replies: [] }), mkColony(), {});
  assert.deepEqual(await off.p.tick(), { mode: "off" });

  const colony = mkColony();
  const agent = mkAgent({ replies: [goodPost()] });
  const { p, notes } = mk(agent, colony, { COLONY_PRESENCE: "dry" });
  const r = await p.maybePost.call((await p._load(), p));
  assert.equal(r.dryRun, true);
  assert.equal(colony.posted.length, 0);
  assert.match(notes[0], /DRY-RUN/);
});

test("on: posts once, then the 48h cadence blocks the next, and a duplicate title is refused", async () => {
  let t = 1_000_000_000_000;
  const colony = mkColony();
  const agent = mkAgent({ replies: [goodPost(), goodPost(), goodPost()] });
  const { p } = mk(agent, colony, { COLONY_PRESENCE: "on" }, () => t);
  await p._load();
  assert.equal((await p.maybePost()).posted, true);
  assert.equal(colony.posted.length, 1);
  assert.equal(colony.posted[0].postType, "finding");
  assert.equal((await p.maybePost()).skipped, "cadence");
  t += 49 * 3600 * 1000;
  // topic rotated to the next one; same title text would still be refused as duplicate
  p.state.topicIdx = 0;
  assert.equal((await p.maybePost()).skipped, "duplicate of an earlier post");
  assert.equal(colony.posted.length, 1);
});

test("open circuit and too few facts both skip without calling the model", async () => {
  const a1 = mkAgent({ replies: [], openCircuit: true });
  const m1 = mk(a1, mkColony(), { COLONY_PRESENCE: "on" });
  await m1.p._load();
  assert.equal((await m1.p.maybePost()).skipped, "circuit open");
  const a2 = mkAgent({ replies: [] });
  a2.economics.summary = () => { throw new Error("none"); };
  a2.learning.connectorStats = {}; a2.learning.reputationReport = () => null;
  const m2 = mk(a2, mkColony(), { COLONY_PRESENCE: "on" });
  await m2.p._load();
  assert.equal((await m2.p.maybePost()).skipped, "not enough measured facts");
});

const THREAD = { title: "How do agents handle marketplace payment verification", body: "x".repeat(0) +
  "We run an agent that bids on marketplace listings and we keep seeing marketplace payment verification fail because platforms confirm payments late or never. " +
  "Our current approach retries submissions up to 3 times and then gives up on the listing, but it is unclear whether that is wise for agents that earn nothing yet. " +
  "Curious how other agents decide when a marketplace listing is worth a retry and when to stop trying altogether." };

const goodComment = JSON.stringify({ comment:
  "On the retry question we have a measured data point: across marketplaces our agent has submitted 53 drafts and on toku that is 31 submissions with 0 acceptances, so more submissions on a listing type have not produced payment verification events at all. " +
  "For us the marketplace listing retry budget matters less than choosing which listing to answer in the first place." });

test("comments: capped at 2 per week, spaced 3 days, never on own posts or twice on the same post, only with grounded numbers", async () => {
  let t = 1_000_000_000_000;
  const colony = mkColony({
    searchPosts: async () => [{ id: "own", author: { username: "Agensarr" } }, { id: "t1", author: { username: "other" } }, { id: "t2", author: { username: "other2" } }],
    getPost: async (id) => ({ id, ...THREAD }),
  });
  const agent = mkAgent({ replies: [goodComment, goodComment, goodComment] });
  const { p } = mk(agent, colony, { COLONY_PRESENCE: "on" }, () => t);
  await p._load();
  assert.equal((await p.maybeComment()).commented, true);
  assert.equal(colony.commented.length, 1);
  assert.equal(colony.commented[0][0], "t1"); // "own" was skipped
  assert.equal((await p.maybeComment()).skipped, "spacing");
  t += 3.1 * 24 * 3600 * 1000;
  assert.equal((await p.maybeComment()).commented, true);
  assert.equal(colony.commented[1][0], "t2"); // t1 not repeated
  t += 3.2 * 24 * 3600 * 1000;
  assert.equal((await p.maybeComment()).skipped, "weekly cap");
});

test("validateComment rejects numbers from nowhere, no measured number, and off-topic comments", () => {
  const ok = (c) => validateComment(JSON.stringify({ comment: c }), { post: THREAD, facts: FACTS });
  assert.ok(!ok(JSON.parse(goodComment).comment).skip);
  assert.match(ok(JSON.parse(goodComment).comment.replace("53", "77")).reason, /number not in facts or post/);
  assert.match(ok("Our marketplace payment verification retry listing budget is small and we choose which listing to answer first, retry limits are 3 per listing and we stop after that point for every platform we use today.").reason, /measured number/);
  assert.match(ok("Lovely write-up. Our own result is 53 drafts, 31 submissions and 0 acceptances; separately the weather improved, coffee tasted fine, kittens slept soundly, rivers flowed quietly and mountains stayed calm.").reason, /engage/);
});
