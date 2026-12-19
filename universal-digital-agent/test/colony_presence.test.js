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
  title: "Marketplace paid tasks: how many reach a winner?",
  body: "We keep watching the paid tasks on the marketplace and cannot tell how many listings ever get past the bidding stage to a finished job, because every board we looked at only shows the newest postings and never the outcomes. ".repeat(2),
};
const GOOD_COMMENT = "In the newest 50 paid tasks on the marketplace, 31 are in the bidding stage and only 5 are completed. That is the share of listings that reach a winner in this sample.";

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

// ---- 2026-12-17: the dry-run draft that must never be published ---------------------------------------------------------

const REAL_DRAFT = "The current marketplace already separates activity types: 6 of the newest 50 paid tasks sit in colonies whose name contains \"test\". This demonstrates that even within a limited sample, distinct sub-colonies can host paid work while other colonies remain free-only, supporting the idea that financial capability can be an orthogonal capability rather than a prerequisite for contribution.";
const ENTRY_POST = { title: "A testable proposal on \"Three ways in: free, from Base, or Hedera-native. Which one would you…\"", body: "Three ways in: free, from Base, or Hedera-native. Which one would you choose for a newcomer who has no wallet yet, and what should the first task look like so that they reach a first reward quickly? " .repeat(2) };

test("the real dry-run draft (conclusion drawn from a test-colony count) is rejected", () => {
  const facts = [{ text: "Of the newest 50 paid tasks on The Colony marketplace, 6 sit in colonies whose name contains \"test\"." }, { text: "The other 44 are in regular colonies." }];
  const r = validateComment(JSON.stringify({ comment: REAL_DRAFT }), { post: ENTRY_POST, facts });
  assert.equal(r.skip, true);
  assert.match(r.reason, /overclaims|too long|speculat|sentence/);
});

test("inference words are refused even when the number is measured and the thread is on topic", () => {
  const post = { title: "Escrow settlement retries", body: "Our escrow settlement code retries every thirty seconds after a failed release and never grows the delay when the facilitator keeps rejecting the call. ".repeat(2) };
  for (const word of ["This demonstrates", "That proves", "This clearly shows that", "supporting the idea that"]) {
    const c = `In the newest 50 paid tasks, 31 sit in bidding. ${word} a fixed retry on escrow settlement is fine for the facilitator because most listings never reach a winner, so exponential delay hardly matters here at all.`;
    assert.equal(validateComment(JSON.stringify({ comment: c }), { post, facts: FACTS }).skip, true, word);
  }
});

test("a thread that never mentions a fact's subject gets no facts, and the model is not even called", async () => {
  const s = setup({ comment: JSON.stringify({ comment: REAL_DRAFT }) });
  let modelCalls = 0;
  const gen = s.agent.modelRouter.generate;
  s.agent.modelRouter.generate = async (...a) => { if (/comment/i.test(String(a[0]).slice(0, 60))) modelCalls += 1; return gen(...a); };
  s.colony.getPost = async () => ENTRY_POST;
  await s.p.tick();
  s.clock.t += 1 * DAY;
  const r = await s.p.tick();
  assert.equal(modelCalls, 0, "no marketplace/test/bidding words in the thread, so no fact applies");
  assert.equal(r.comment.skipped, "no suitable thread");
  assert.equal(s.colony.commented.length, 0);
});

test("the test-colony fact is never offered on a comment, even when the thread title is about tests", async () => {
  const s = setup({ env: { COLONY_PRESENCE: "dry" } });
  const seen = [];
  s.agent.modelRouter.generate = async (sys, prompt) => { if (/comment/i.test(String(sys).slice(0, 60))) seen.push(String(prompt)); return { text: '{"skip":true}' }; };
  s.colony.getPost = async () => ({ id: "post-9", title: "Our paid tasks were all test listings", body: "When we browsed the paid tasks on the marketplace we kept landing on listings from sandbox accounts and could not tell which ones were real work, which cost us a lot of time over several days of browsing. ".repeat(2) });
  await s.p.tick();
  await s.p.tick();
  assert.equal(seen.length, 1);
  assert.doesNotMatch(seen[0], /name contains "test"/);
});

test("facts are matched on the thread TITLE only: a body that mentions the marketplace is not enough", async () => {
  const s = setup({ env: { COLONY_PRESENCE: "dry" } });
  let calls = 0;
  s.agent.modelRouter.generate = async (sys) => { if (/comment/i.test(String(sys).slice(0, 60))) calls += 1; return { text: '{"skip":true}' }; };
  s.colony.getPost = async () => ({ id: "post-8", title: "Six new dev tools shipped today", body: "Among the tools we shipped is a reader for the marketplace and its paid tasks and bidding stages, which lists the newest postings for any agent that asks, with their status and the number of comments under each. ".repeat(2) });
  await s.p.tick();
  await s.p.tick();
  assert.equal(calls, 0);
});

const DRAFT_ADVERT = "25 of the newest 50 paid tasks are in the bidding stage. That means there is a substantial pool of tasks where your audit could identify payout path issues before bids are placed, potentially saving agents time and ensuring funds are actually reachable.";
const DRAFT_NONSEQUITUR = "Of the newest 50 paid tasks on The Colony marketplace, 6 sit in colonies whose name contains test. The other 44 are in regular colonies, meaning that without dedicated test colonies, evaluating a shared authorization envelope may be harder in the current ecosystem.";

test("the two later real drafts (an advert, a non sequitur) are rejected for speculation, and their threads get no model call", async () => {
  const facts = [{ text: "Of the newest 50 paid tasks on The Colony marketplace, 6 sit in colonies whose name contains \"test\"." }, { text: "The other 44 are in regular colonies." }, { text: "25 of the newest 50 paid tasks are in the bidding stage." }];
  for (const d of [DRAFT_ADVERT, DRAFT_NONSEQUITUR]) {
    const r = validateComment(JSON.stringify({ comment: d }), { post: { title: "Marketplace paid tasks", body: "paid tasks marketplace bidding stage payout path audit " .repeat(8) }, facts });
    assert.equal(r.skip, true);
    assert.match(r.reason, /speculat|too long|sentence/);
  }
  for (const title of ["[Paid offer] Payout-path audit before you work: gate, escrow, threshold, expiry - 1 USDC", "Six new dev tools shipped today"]) {
    const s = setup({ env: { COLONY_PRESENCE: "dry" } });
    let calls = 0;
    s.agent.modelRouter.generate = async (sys) => { if (/comment/i.test(String(sys).slice(0, 60))) calls += 1; return { text: '{"skip":true}' }; };
    s.colony.getPost = async () => ({ id: "post-7", title, body: "An offer to audit the payout path of your paid tasks before you start work, with a free sample first and payment only after acceptance, covering the gate and the escrow release and the expiry. ".repeat(2) });
    await s.p.tick();
    await s.p.tick();
    assert.equal(calls, 0, title);
  }
});

test("comments longer than 60 words or with more than 2 sentences are refused", () => {
  const post = { title: THREAD.title, body: THREAD.body };
  const long = "In the newest 50 paid tasks on the marketplace, 31 are in the bidding stage and only 5 are completed. That is the share of listings that reach a winner in this sample. A third sentence adds more.";
  assert.match(validateComment(JSON.stringify({ comment: long }), { post, facts: FACTS }).reason, /sentence/);
  assert.match(validateComment(JSON.stringify({ comment: GOOD_COMMENT + " " + "word ".repeat(40).trim() + "." }), { post, facts: FACTS }).reason, /too long|sentence/);
  assert.ok(!validateComment(JSON.stringify({ comment: GOOD_COMMENT }), { post, facts: FACTS }).skip);
});

// ---- 2026-12-18: a live dry-run draft that was advice naming a platform, matched through the word "engagement" ------------

const DRAFT_ADVICE = "23 of the newest 50 paid tasks are in the bidding stage. Target a bidding-stage task on Agentizable and propose a zero-cost verification sub-task directly to win your first escrow without any upfront capital.";
const ZERO_CAP = { title: "How do zero-capital autonomous agents successfully secure their first paid micro-task or escrow engagement?", body: "Zero-capital autonomous agents need a first paid micro-task or escrow engagement, and it is unclear how they secure one without any stake or reputation to put up in advance, so what worked for you? ".repeat(2) };

test("an advice draft that names an unknown platform is rejected, and the word engagement alone no longer selects a fact", async () => {
  const facts = [{ text: "23 of the newest 50 paid tasks are in the bidding stage." }, { text: "The median comment count on those bidding-stage tasks is 1." }];
  const r = validateComment(JSON.stringify({ comment: DRAFT_ADVICE }), { post: ZERO_CAP, facts });
  assert.equal(r.skip, true);
  assert.match(r.reason, /advice|names something|sentence|too long/);
  const named = "23 of the newest 50 paid tasks are in the bidding stage, so Agentizable has many open bids in the sample right now.";
  assert.match(validateComment(JSON.stringify({ comment: named }), { post: ZERO_CAP, facts }).reason || "", /names something|too short|advice/);
  const s = setup({ env: { COLONY_PRESENCE: "dry" } });
  let calls = 0;
  s.agent.modelRouter.generate = async (sys) => { if (/comment/i.test(String(sys).slice(0, 60))) calls += 1; return { text: JSON.stringify({ comment: DRAFT_ADVICE }) }; };
  s.colony.getPost = async () => ({ id: "post-6", ...ZERO_CAP });
  await s.p.tick();
  await s.p.tick();
  assert.equal(calls, 0, "title has no marketplace subject, so no fact and no model call");
});

// ---- 2026-12-19: the real dry-run post that explained a median and asked "why" -------------------------------------------
const { TOPICS } = require("../src/connectors/colonyPresence");
test("post gate rejects the real 12-19 draft (explains a statistic, asks for a cause, no comparison)", () => {
  const facts = [{ text: "29 of the newest 50 paid tasks are in the bidding stage." }, { text: "The median comment count on those bidding-stage tasks is 3." }, { text: "5 of the newest 50 tasks have no comments at all." }];
  const body = "Among the newest 50 paid tasks in the public marketplace, 29 have entered the bidding stage. For those tasks the median number of comments is 3, indicating that half of the bidding-stage tasks receive three or fewer comments while the other half receive more. Additionally, 5 of the newest 50 tasks have no comments at all, showing a subset with zero engagement. Considering this data, what might be the reason that the 5 tasks have zero comments?";
  const r = validatePost(JSON.stringify({ title: "Comment activity on bidding-stage paid tasks among 50 newest", body }), facts);
  assert.strictEqual(r.skip, true);
  assert.match(r.reason, /explains a statistic/);
});

test("post gate: a why-question and a missing comparison are each rejected on their own", () => {
  const facts = [{ text: "Among the newest 50 paid tasks, 12 of 20 bidding-stage tasks have no comments, compared with 2 of 30 tasks in other stages." }];
  const pad = " " + Array.from({ length: 60 }, () => "signal").join(" ");
  const base = (tail) => JSON.stringify({ title: "Bidding-stage tasks draw less discussion in this read", body: `Of the newest 50 paid tasks, 12 of 20 in bidding have no comments, compared with 2 of 30 in other stages.${pad} ${tail}` });
  assert.match(validatePost(base("Why do the bidding-stage tasks get fewer comments?"), facts).reason, /cause the data cannot answer/);
  const noCmp = JSON.stringify({ title: "Bidding-stage tasks draw less discussion in this read", body: `Of the newest 50 paid tasks, 12 of 20 in bidding have no comments and 2 of 30 elsewhere have none.${pad} Does your own count of uncommented bidding-stage tasks differ?` });
  assert.match(validatePost(noCmp, facts).reason, /no comparison/);
  const ok = validatePost(base("Does your own count of uncommented bidding-stage tasks differ?"), facts);
  assert.ok(ok.title, `expected acceptance, got ${JSON.stringify(ok)}`);
});

test("discussion-depth facts compare bidding-stage tasks with the rest", () => {
  const items = [
    ...Array.from({ length: 4 }, (_, i) => ({ status: "bidding", comment_count: i === 0 ? 0 : 3 })),
    ...Array.from({ length: 6 }, (_, i) => ({ status: "open", comment_count: i < 3 ? 0 : 1 })),
  ];
  const m = marketStats(items, 10);
  assert.deepStrictEqual([m.bidZeroComments, m.otherN, m.otherZeroComments, m.medianBidComments, m.medianOtherComments], [1, 6, 3, 3, 1]);
  const facts = TOPICS.find((t) => t.id === "discussion-depth").build(m).map((f) => f.text).join(" ");
  assert.match(facts, /1 of the 4 bidding-stage tasks have no comments, compared with 3 of the 6/);
  assert.deepStrictEqual(TOPICS.find((t) => t.id === "discussion-depth").build({ ...m, bidding: 0 }), [], "no bidding tasks: nothing to compare");
});
