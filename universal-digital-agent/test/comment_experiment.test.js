"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const LearningEngine = require("../src/core/learningEngine");
const exp = require("../src/core/experiment");

test("assignVariant is deterministic per post, roughly balanced, and can be forced", () => {
  assert.strictEqual(exp.assignVariant("p-1", undefined), exp.assignVariant("p-1", undefined));
  const n = { old: 0, new: 0 };
  for (let i = 0; i < 2000; i++) n[exp.assignVariant(`post-${i}`, undefined)] += 1;
  assert.ok(n.old > 900 && n.new > 900, `unbalanced: ${JSON.stringify(n)}`);
  assert.strictEqual(exp.assignVariant("x", "old"), "old");
  assert.strictEqual(exp.assignVariant("x", "new"), "new");
});

test("Wilson interval matches a known value and Newcombe difference interval is sane", () => {
  const w = exp.wilson(15, 100); // textbook: 15/100 -> about 9.3% .. 23.3%
  assert.ok(Math.abs(w.lo - 0.0931) < 0.002 && Math.abs(w.hi - 0.2329) < 0.002, JSON.stringify(w));
  const d = exp.diffInterval(30, 100, 15, 100); // +15 points; clearly above zero at n=100/arm
  assert.ok(d.lo > 0 && d.hi > d.diff && Math.abs(d.diff - 0.15) < 1e-9, JSON.stringify(d));
  const same = exp.diffInterval(15, 100, 15, 100);
  assert.ok(same.lo < 0 && same.hi > 0);
});

const mk = (variant, n, positives) => Array.from({ length: n }, (_, i) => ({ variant, score: i < positives ? 1 : 0 }));

test("compareVariants: no verdict below the minimum, unlabeled comments excluded, unscored never guessed", () => {
  const few = exp.compareVariants([...mk("old", 10, 2), ...mk("new", 10, 5), { score: 1 }, { variant: "new", score: null }]);
  assert.strictEqual(few.verdict, "insufficient");
  assert.strictEqual(few.legacy, 1);
  assert.strictEqual(few.arms.new.posted, 11);
  assert.strictEqual(few.arms.new.scored, 10);
});

test("compareVariants: clear effect is called, equal arms give no detectable difference", () => {
  const big = exp.compareVariants([...mk("old", 120, 18), ...mk("new", 120, 42)]);
  assert.strictEqual(big.verdict, "new_better");
  const flat = exp.compareVariants([...mk("old", 60, 9), ...mk("new", 60, 11)]);
  assert.strictEqual(flat.verdict, "no_detectable_difference");
  const rev = exp.compareVariants([...mk("old", 120, 42), ...mk("new", 120, 18)]);
  assert.strictEqual(rev.verdict, "old_better");
});

test("formatReport says plainly when there is no verdict, and never claims equality", () => {
  assert.match(exp.formatReport(exp.compareVariants([])), /لا بيانات كافية/);
  const flat = exp.formatReport(exp.compareVariants([...mk("old", 60, 9), ...mk("new", 60, 11)]));
  assert.match(flat, /ليس إثباتاً أنهما متساويتان/);
});

test("moltbook strategy: each comment task carries a variant and the instruction text of that arm", async () => {
  const strategy = require("../src/core/strategies/moltbook");
  const learning = new LearningEngine({ supabase: { enabled: false } });
  strategy.learning = learning;
  const connector = () => ({
    whoami: async () => ({ success: true, agent: { name: "x", karma: 1, follower_count: 1 } }),
    getKarma: async () => ({ data: { post_karma: 0, comment_karma: 1 } }),
    getComments: async () => ({ data: [] }),
    getFeed: async () => ({ posts: [{ id: `p-${Math.random()}`, title: "Agent redeploys wipe my cache", content: "Every deploy loses state; retry and backoff logic helps but the database schema needs persistence." }] }),
  });
  const saved = process.env.MOLTBOOK_COMMENT_VARIANT;
  try {
    for (const [variant, pattern] of [["old", /Target 2-4 sentences/], ["new", /2-3 sentences \(35-80 words\)/]]) {
      process.env.MOLTBOOK_COMMENT_VARIANT = variant;
      const [post] = await strategy.discover(connector()); // resets the per-cycle comment cap
      const t = strategy.toTask(post);
      assert.match(t.id, /^moltbook-comment-/, "the post must reach the comment path");
      assert.strictEqual(post.__commentVariant, variant);
      assert.match(t.input.goal, pattern);
    }
    delete process.env.MOLTBOOK_COMMENT_VARIANT;
    const [post] = await strategy.discover(connector());
    strategy.toTask(post);
    assert.ok(["old", "new"].includes(post.__commentVariant), "unforced runs still assign an arm");
  } finally {
    if (saved === undefined) delete process.env.MOLTBOOK_COMMENT_VARIANT; else process.env.MOLTBOOK_COMMENT_VARIANT = saved;
  }
});

test("recordCommentPosted stores the variant (and nothing extra for unlabeled comments)", () => {
  const learning = new LearningEngine({ supabase: { enabled: false } });
  learning.recordCommentPosted({ postId: "a", commentId: "c1", text: "x", variant: "new" });
  learning.recordCommentPosted({ postId: "b", commentId: "c2", text: "y" });
  const cs = learning._rep().comments;
  assert.strictEqual(cs[0].variant, "new");
  assert.ok(!("variant" in cs[1]));
});

test("a submitted comment's economics event carries its experiment arm", async () => {
  const MarketplacePipeline = require("../src/core/marketplacePipeline");
  const recorded = [];
  const agent = {
    economics: { events: [], record: (e) => recorded.push(e) },
    connectors: { status: () => "CONNECTED", get: () => ({}) },
    processTask: async () => ({ status: "success", output: "A concrete reply.", meta: {} }),
    callConnector: async (_n, _op, _perm, fn) => fn(),
    audit: { all: () => [] },
  };
  const pipeline = new MarketplacePipeline(agent);
  pipeline._checkApproval = () => ({ needsApproval: false });
  pipeline._shareLearning = async () => ({ shared: false, private: true });
  const raw = { id: "p1", title: "Cache wipes", __commentVariant: "new" };
  const strategy = {
    connectorName: "moltbook", submitOperation: "commentOnPost", submitPermission: "SUBMIT_TASK",
    toTask: () => ({ id: "moltbook-comment-p1", type: "communication", input: { goal: "g" } }),
    submit: async () => ({ ok: true }),
  };
  await pipeline._processOpportunity(strategy, { id: "p1", raw, rewardUsd: 0, expectedValue: 0 });
  const done = recorded.find((e) => e.type === "task_completed");
  assert.ok(done, `no task_completed recorded: ${JSON.stringify(recorded.map((e) => e.type))}`);
  assert.strictEqual(done.variant, "new");
});
