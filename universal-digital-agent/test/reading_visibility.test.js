"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const LearningEngine = require("../src/core/learningEngine");
const moltbook = require("../src/core/strategies/moltbook");
const experiment = require("../src/core/experiment");
const { ColonyPresence } = require("../src/connectors/colonyPresence");
const { PlatformLimits } = require("../src/core/platformLimits");
const { buildDailyReport } = require("../src/core/dailyReport");

const newLearning = () => new LearningEngine({ supabase: { enabled: false } });

test("extractReplies: nested and flat (parent_id) encodings, own replies and duplicates dropped, text normalised", () => {
  const mine = { id: "c1", replies: [{ id: "r1", author: { name: "Alice" }, content: "  Does that hold\nunder retries? " }, { id: "r2", author: { name: "Me" }, content: "my own follow-up" }] };
  const res = { data: [mine, { id: "r1", parent_id: "c1", author: { name: "Alice" }, content: "dup" }, { id: "r3", parent_id: "c1", author_name: "Bob", text: "Good point about the 429." }, { id: "x9", parent_id: "other", content: "not ours" }] };
  const out = moltbook._extractReplies(res, mine, "Me");
  assert.deepStrictEqual(out.map((r) => [r.id, r.author, r.text]), [["r1", "Alice", "Does that hold under retries?"], ["r3", "Bob", "Good point about the 429."]]);
});

test("recordReplies/repliesReport: 'never looked' differs from 'looked, none'; dedupes; counts per comment", () => {
  const l = newLearning();
  assert.strictEqual(l.repliesReport().checked, false);
  l.recordCommentPosted({ postId: "p", commentId: "c1", text: "x" });
  assert.strictEqual(l.recordReplies("c1", []), 0);
  const empty = l.repliesReport();
  assert.deepStrictEqual([empty.checked, empty.recent], [true, 0]);
  assert.strictEqual(l.recordReplies("c1", [{ id: "r1", author: "A", text: "hello ".repeat(200) }], { postId: "p" }), 1);
  assert.strictEqual(l.recordReplies("c1", [{ id: "r1", author: "A", text: "again" }]), 0, "same reply is not counted twice");
  const r = l.repliesReport();
  assert.deepStrictEqual([r.recent, r.commentsWithReplies, r.total], [1, 1, 1]);
  assert.ok(r.samples[0].text.length <= 160);
  assert.strictEqual(l._rep().comments[0].replyCount, 1);
});

test("trackReputation path: re-reading a tracked comment's thread records its replies without extra requests", async () => {
  const l = newLearning();
  moltbook.learning = l;
  l.recordCommentPosted({ postId: "p1", commentId: "c1", text: "x", variant: "new" });
  l._rep().comments[0].at -= 3600 * 1000; // old enough to be re-checked
  let commentFetches = 0;
  const connector = {
    whoami: async () => ({ success: true, agent: { name: "Me", karma: 5, follower_count: 1 } }),
    getKarma: async () => ({ data: { post_karma: 0, comment_karma: 5 } }),
    getComments: async () => { commentFetches += 1; return { data: [{ id: "c1", score: 2, replies: [{ id: "r1", author: { name: "Alice" }, content: "Which timeout do you mean?" }] }] }; },
    getFeed: async () => ({ posts: [] }),
  };
  await moltbook.discover(connector);
  assert.strictEqual(commentFetches, 1);
  const r = l.repliesReport();
  assert.deepStrictEqual([r.checked, r.recent], [true, 1]);
  assert.strictEqual(r.samples[0].author, "Alice");
  assert.strictEqual(l._rep().comments[0].score, 2);
});

test("experiment report shows assigned vs posted per arm and flags a pre-publication imbalance", () => {
  const cmp = experiment.compareVariants([{ variant: "new", score: 1 }, { variant: "new", score: 0 }], { old: 9, new: 3 });
  assert.deepStrictEqual([cmp.arms.old.assigned, cmp.arms.new.assigned, cmp.arms.new.posted], [9, 3, 2]);
  const text = experiment.formatReport(cmp);
  assert.match(text, /أُسند 9/);
  assert.match(text, /نسبة ما وصل إلى النشر من المُسنَد: القديمة 0\.0%، الجديدة 66\.7%/);
  assert.doesNotMatch(experiment.formatReport(experiment.compareVariants([], { old: 2, new: 3 })), /نسبة ما وصل/, "no ratio line on tiny counts");
});

test("noteVariantAssigned counts draws; the moltbook strategy draws once per comment task", async () => {
  const l = newLearning();
  moltbook.learning = l;
  process.env.MOLTBOOK_COMMENT_VARIANT = "old";
  try {
    const connector = {
      whoami: async () => ({ agent: { name: "Me" } }), getKarma: async () => ({ data: {} }), getComments: async () => ({ data: [] }),
      getFeed: async () => ({ posts: [{ id: "a1", title: "Agent redeploys wipe my cache", content: "Every deploy loses state; retry and backoff logic helps but the database schema needs persistence." }] }),
    };
    const [post] = await moltbook.discover(connector);
    moltbook.toTask(post);
    assert.deepStrictEqual(l._rep().variantAssigned, { old: 1 });
  } finally { delete process.env.MOLTBOOK_COMMENT_VARIANT; }
});

function presence(listFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "colvis-"));
  const clock = { t: Date.UTC(2026, 11, 20, 12) };
  const colony = { getNotifications: async () => listFn() };
  const agent = { limits: new PlatformLimits({ now: () => clock.t, env: {} }), learning: {} };
  const p = new ColonyPresence({ agent, colony, env: { COLONY_PRESENCE: "dry" }, now: () => clock.t, statePath: path.join(dir, "s.json"), notify: async () => {} });
  p.state = { authOkAt: 1, lastPostAt: 0, lastDryAt: 0, lastCommentAt: 0, topicIdx: 0, hashes: [], commentedIds: [], inbox: null };
  return { p, clock, agent };
}

test("Colony inbox is classified by type with truncated third-party samples", async () => {
  const { p } = presence(() => ({ items: [
    { type: "reply", actor: { username: "bob" }, body: "x".repeat(400) },
    { type: "vote", from: { name: "amy" } },
    { kind: "reply", message: "second reply" },
  ] }));
  const list = await p.readInbox();
  assert.strictEqual(list.length, 3);
  assert.deepStrictEqual(p.state.inbox.byType, { reply: 2, vote: 1 });
  assert.strictEqual(p.state.inbox.samples[0].from, "bob");
  assert.ok(p.state.inbox.samples[0].text.length <= 160);
});

test("Colony skip reasons are counted per day, numbers normalised, old days dropped, top reasons reported", () => {
  const { p, clock } = presence(() => []);
  p._note("post", "validation: number not in facts: 99");
  p._note("post", "validation: number not in facts: 31");
  p._note("comment", "no market fact matches the thread title");
  const rep = p.skipReport(2);
  assert.deepStrictEqual(rep[0], { reason: "post: validation: number not in facts: #", n: 2 });
  for (let d = 1; d <= 9; d++) { clock.t += 24 * 3600 * 1000; p._note("post", "cadence"); }
  assert.ok(Object.keys(p.state.skips).length <= 7, "only the last 7 days are kept");
});

test("daily report explains Colony silence and shows replies, inbox types and the experiment ratio", async () => {
  const { p, agent } = presence(() => []);
  p.state.inbox = { at: 1, count: 3, byType: { reply: 2, vote: 1 }, samples: [{ type: "reply", from: "bob", text: "which fields?" }] };
  p._note("comment", "no market fact matches the thread title");
  const l = newLearning();
  l.recordCommentPosted({ postId: "p", commentId: "c1", text: "x", variant: "new" });
  l.recordReplies("c1", [{ id: "r1", author: "Alice", text: "Which timeout?" }]);
  agent.learning = l;
  const text = await buildDailyReport({ agent, presence: p, now: p.now() });
  assert.match(text, /reply: 2، vote: 1/);
  assert.match(text, /• reply من bob: which fields\?/);
  assert.match(text, /no market fact matches the thread title ×1/);
  assert.match(text, /1 ردّاً على 1 تعليق/);
  assert.match(text, /• Alice: Which timeout\?/);
});
