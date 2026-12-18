"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const EconomicIntelligence = require("../src/core/economicIntelligence");
const LearningEngine = require("../src/core/learningEngine");
const AgentBrain = require("../src/core/agentBrain");
const UniversalAgent = require("../src/core/universalAgent");
const MarketplacePipeline = require("../src/core/marketplacePipeline");
const { expectedValue } = require("../src/core/opportunityEngine");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 24);

function setup() {
  const economics = new EconomicIntelligence({ strictRevenue: true, supabase: { enabled: false } });
  const learning = new LearningEngine({ supabase: { enabled: false } });
  const brain = new AgentBrain({ economics, learning, now: () => NOW });
  return { economics, learning, brain };
}

function deliver(economics, connector, i, { expected = 1, ageDays = 10 } = {}) {
  economics.record({ type: "task_completed", taskId: `${connector}-${i}`, connector, expectedRevenueUsd: expected, costUsd: 0, tokenUsage: 500, timestamp: NOW - ageDays * DAY });
}

test("fake profit: expected reward is never income; only confirmed payments count, attributed by task", () => {
  const { economics } = setup();
  deliver(economics, "openTask", 1, { expected: 5 });
  deliver(economics, "openTask", 2, { expected: 5 });
  assert.strictEqual(economics.summary().totalProfitUsd, 0);
  economics.recordPayment({ taskId: "openTask-1", amountUsd: 4, txSignature: "0xabc" }); // no connector on the payment: resolved via its task
  const perf = economics.connectorPerformance({ now: NOW }).openTask;
  assert.strictEqual(perf.paidUsd, 4);
  assert.strictEqual(perf.expectedUsd, 10);
  assert.strictEqual(perf.realizationRate, 0.4);
  assert.strictEqual(economics.overdueExpectedUsd({ now: NOW }), 5); // the unpaid one, past grace
  assert.strictEqual(economics.summary().totalProfitUsd, 4);
  assert.strictEqual(economics.bestPlatform().connector, "openTask");
});

test("per-connector lifetime facts survive pruning", () => {
  const { economics } = setup();
  deliver(economics, "agenc", 1, { expected: 2 });
  economics.recordPayment({ taskId: "agenc-1", amountUsd: 2, txSignature: "0x1" });
  economics.prune({ maxEntries: 0 + 1 }); // keep 1 event, fold the rest
  const perf = economics.connectorPerformance({ now: NOW }).agenc;
  assert.strictEqual(perf.paidUsd, 2);
  assert.strictEqual(perf.completed, 1);
});

test("realization: thin data -> prior; unpaid history lowers trust; paid history raises it", () => {
  const { economics, brain } = setup();
  assert.strictEqual(brain.realizationRate("nobody"), 0.5);
  for (let i = 0; i < 10; i++) deliver(economics, "ghost", i);
  for (let i = 0; i < 10; i++) deliver(economics, "payer", i);
  for (let i = 0; i < 10; i++) economics.recordPayment({ taskId: `payer-${i}`, amountUsd: 1, txSignature: `0xp${i}` });
  assert.ok(brain.realizationRate("ghost") < 0.1, "never-paid connector must be heavily discounted");
  assert.ok(brain.realizationRate("payer") > 0.9, "reliably-paying connector must be trusted");
  const base = { rewardUsd: 10, successProbability: 0.5, estimatedModelCostUsd: 0, platformFeeUsd: 0 };
  assert.strictEqual(expectedValue({ ...base }), 5);
  assert.ok(expectedValue({ ...base, realizationRate: brain.realizationRate("ghost") }) < 0.5);
});

test("token waste: a connector with many deliveries and $0 paid is throttled, probed occasionally", () => {
  const { economics, brain } = setup();
  for (let i = 0; i < 10; i++) deliver(economics, "ghost", i);
  const modes = [1, 2, 3, 4, 5].map(() => brain.planCycle({ connectorName: "ghost" }, { maxOpportunities: 2 }));
  assert.deepStrictEqual(modes.map((m) => m.mode), ["probe", "throttled", "throttled", "throttled", "probe"]);
  assert.strictEqual(modes[0].maxOpportunities, 1);
  assert.strictEqual(modes[1].run, false);
});

test("exploration, reputation exemption and bid patience", () => {
  const { economics, learning, brain } = setup();
  assert.strictEqual(brain.planCycle({ connectorName: "new" }, { maxOpportunities: 2 }).mode, "explore");
  for (let i = 0; i < 10; i++) deliver(economics, "social", i);
  assert.strictEqual(brain.planCycle({ connectorName: "social", reputationOnly: true }, {}).run, true);
  for (let i = 0; i < 24; i++) learning.recordAttempt("bidder", { won: false });
  assert.strictEqual(brain.planCycle({ connectorName: "bidder" }, {}).mode, "probe");
  assert.strictEqual(brain.planCycle({ connectorName: "bidder" }, {}).run, false);
  learning.recordWin("bidder"); // one observed acceptance clears the suspicion
  assert.notStrictEqual(brain.planCycle({ connectorName: "bidder" }, {}).mode, "throttled");
});

test("learning: re-posted listing (new id, same text) is recognised; lessons merge and recall", () => {
  const { learning } = setup();
  learning.markContentSeen("c", "Build a Telegram bot for restaurant orders 2026-11-01", "id-1");
  assert.ok(learning.isContentSeen("c", "build a TELEGRAM bot for restaurant orders (2026-11-24)"));
  assert.ok(!learning.isContentSeen("c", "Translate a legal contract into German"));
  const { fresh, duplicates } = learning.partitionDuplicateContent("c", [{ t: "Build a Telegram bot for restaurant orders" }, { t: "Write a poem about the sea and sky" }, { t: "Write a poem about the sea and sky!" }], (o) => o.t);
  assert.strictEqual(fresh.length, 1); // batch-internal duplicate removed too
  assert.strictEqual(duplicates.length, 2);

  assert.strictEqual(learning.addLocalLesson({ kind: "negative", connector: "c", text: "Proposal was rejected: too generic and ignored the budget" }).stored, true);
  assert.strictEqual(learning.addLocalLesson({ kind: "negative", connector: "c", text: "Proposal was rejected: too generic and ignored the budget" }).merged, true);
  const r = learning.recallLocalLessons("write a generic proposal ignoring budget", { connector: "c" });
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].kind, "negative");
});

test("pipeline: the same job re-posted under a new id is not drafted (no LLM tokens) a second time", async () => {
  const agent = new UniversalAgent({});
  agent.autonomyLevel = 3;
  let llmCalls = 0;
  agent.processTask = async () => { llmCalls++; return { status: "success", output: "proposal text", meta: { tokenUsage: 300, costUsd: 0 } }; };
  agent.callConnector = async (_c, _o, _p, fn) => fn();
  agent.connectors.status = () => "NOT_CONNECTED";
  agent.connectors.get = () => ({});
  let listing = [{ id: "A1", title: "Scrape product pages into CSV", description: "Need python scraper for 200 product pages", budget: 20 }];
  const strategy = {
    connectorName: "fake", discoverOperation: "discover", discoverPermission: "READ_PUBLIC_WEB", submitOperation: "submit", submitPermission: "SUBMIT_TASK",
    discover: async () => listing,
    toOpportunity: (raw) => ({ id: raw.id, type: "job", rewardUsd: raw.budget, successProbability: 0.5 }),
    toTask: (raw) => ({ id: `fake-${raw.id}`, type: "communication", input: { goal: raw.title } }),
    submit: async () => ({ ok: true }),
  };
  const pipeline = new MarketplacePipeline(agent);
  const c1 = await pipeline.runCycle(strategy, { maxOpportunities: 2 });
  assert.strictEqual(c1.results.length, 1);
  listing = [{ id: "A2", title: "Scrape product pages into CSV", description: "Need python scraper for 200 product pages", budget: 20 }]; // re-post, new id
  const c2 = await pipeline.runCycle(strategy, { maxOpportunities: 2 });
  assert.strictEqual(c2.skippedDuplicateContent, 1);
  assert.strictEqual(c2.results.length, 0);
  assert.strictEqual(llmCalls, 1);
  // and the ledger never claimed money: a bid is not income
  assert.strictEqual(agent.economics.summary().totalRevenueUsd, 0);
  assert.ok(agent.dashboard().brain.connectors.fake);
});

test("self-diagnosis: repeated auth failures block a connector; QA failures do not", () => {
  const { economics, brain } = setup();
  const strat = { connectorName: "dead" };
  for (let i = 0; i < 3; i++) economics.record({ type: "task_failed", taskId: `d${i}`, connector: "dead", reason: "401 unauthorized", failureKind: "auth", timestamp: NOW });
  assert.strictEqual(brain.planCycle(strat, { maxOpportunities: 2 }).mode, "probe"); // first cycle is the occasional probe
  const plan = brain.planCycle(strat, { maxOpportunities: 2 });
  assert.strictEqual(plan.run, false);
  assert.strictEqual(plan.mode, "blocked");
  assert.strictEqual(brain.planCycle(strat, { maxOpportunities: 2 }).run, false);
  for (let i = 0; i < 5; i++) economics.record({ type: "task_failed", taskId: `q${i}`, connector: "weak", reason: "qa", failureKind: "qa", timestamp: NOW });
  assert.strictEqual(brain.planCycle({ connectorName: "weak" }, { maxOpportunities: 1 }).run, true);
  // a success after the streak un-blocks it
  economics.record({ type: "task_completed", taskId: "ok", connector: "dead", expectedRevenueUsd: 0, timestamp: NOW });
  assert.strictEqual(brain.diagnose("dead").blocked, false);
});

test("dead platform / missing dependency is a config problem (opens the circuit), a listing 404 is not", () => {
  const { classifyError } = LearningEngine;
  assert.strictEqual(classifyError(new Error("OpenTask GET /tasks failed: 404 The deployment could not be found on Vercel. DEPLOYMENT_NOT_FOUND")).kind, "platform_down");
  assert.strictEqual(classifyError(new Error("agentsbazaar package not installed. Run: pip install agentsbazaar")).kind, "config");
  assert.strictEqual(classifyError(new Error("GET /jobs/123 failed: 404 not found")).kind, "listing_defect");
  assert.strictEqual(classifyError(new Error("401 unauthorized")).kind, "auth");
  // real production error (moltJobs, 2026-12-09): a per-listing refusal, never a reason to re-draft or open the circuit
  const forum = classifyError(new Error('MoltJobs POST /jobs/d9b2f0ae/bids failed: 409 {"code":"FORUM_REWARD_AUTOMATIC","message":"This funded forum reward is automatic. Publish your contribution instead of bidding;'));
  assert.strictEqual(forum.kind, "listing_defect");
  assert.strictEqual(forum.perListing, true);
});

// ---- MoltJobs: accepted -> delivered -> paid (income only with proof) ----
function moltJobsHarness({ jobs, txs }) {
  const economics = new EconomicIntelligence({ strictRevenue: true, supabase: { enabled: false } });
  const learning = new LearningEngine({ supabase: { enabled: false } });
  const calls = { submit: [], start: [] };
  const fake = {
    getMyJobs: async () => jobs,
    getJob: async (id) => ({ id, title: "Summarise doc", description: "Summarise this text", budgetUsdc: 5 }),
    startJob: async (id) => { calls.start.push(id); },
    submitWork: async (id, body) => { calls.submit.push({ id, body }); return { ok: true }; },
    getWalletTransactions: async () => txs(),
  };
  const agent = {
    autonomyLevel: 3, economics, learning, brain: new AgentBrain({ economics, learning }),
    connectors: { status: () => "CONNECTED", get: () => fake },
    callConnector: async (n, o, p, fn) => fn(),
    processTask: async () => ({ status: "success", output: "the summary", meta: { model: "m", tokenUsage: 100, costUsd: 0 } }),
  };
  return { pipeline: new MarketplacePipeline(agent), economics, learning, calls };
}

test("moltJobs: assigned job is delivered once; expected revenue is not income", async () => {
  const { pipeline, economics, learning, calls } = moltJobsHarness({ jobs: [{ id: "j1", status: "ASSIGNED" }, { id: "j2", status: "OPEN" }], txs: () => [] });
  const r = await pipeline.deliverAssignedMoltJobs();
  assert.strictEqual(r.results.length, 1);
  assert.deepStrictEqual(calls.submit.map((c) => c.id), ["j1"]);
  assert.strictEqual(calls.submit[0].body.outputData, "the summary");
  assert.strictEqual(economics.summary().totalProfitUsd, 0); // delivered != paid
  assert.strictEqual(learning.connectorStats.moltJobs.wins, 1);
  const again = await pipeline.deliverAssignedMoltJobs(); // the same job must never be delivered twice
  assert.strictEqual(again.results.length, 0);
  assert.strictEqual(calls.submit.length, 1);
});

test("moltJobs payments: counted only with job match AND on-chain hash, and only once", async () => {
  const txs = [
    { type: "ESCROW_RELEASE", amountUsdc: 5, jobId: "j1", txHash: "0xabc" },
    { type: "ESCROW_RELEASE", amountUsdc: 7, jobId: "j1-other", txHash: "0xdef" }, // job we never delivered
    { type: "WITHDRAWAL", amountUsdc: 5, jobId: "j1", txHash: "0x123" }, // money leaving
  ];
  const h = moltJobsHarness({ jobs: [{ id: "j1", status: "ASSIGNED" }], txs: () => txs });
  await h.pipeline.deliverAssignedMoltJobs();
  const r = await h.pipeline.reconcileMoltJobsPayments();
  assert.strictEqual(r.recorded, 1);
  assert.strictEqual(h.economics.summary().totalProfitUsd, 5);
  const r2 = await h.pipeline.reconcileMoltJobsPayments();
  assert.strictEqual(r2.recorded, 0);
  assert.strictEqual(h.economics.summary().totalProfitUsd, 5);
});

test("moltJobs payments: a credit without a tx hash is reported, never counted", async () => {
  const h = moltJobsHarness({ jobs: [{ id: "j1", status: "ASSIGNED" }], txs: () => [{ type: "CREDIT", amountUsdc: 5, jobId: "j1" }] });
  await h.pipeline.deliverAssignedMoltJobs();
  const r = await h.pipeline.reconcileMoltJobsPayments();
  assert.strictEqual(r.recorded, 0);
  assert.strictEqual(r.unproven, 1);
  assert.strictEqual(h.economics.summary().totalProfitUsd, 0);
});

test("communication prompt carries a hard length limit below the QA ceiling", () => {
  const { CAPABILITIES } = require("../src/capabilities/definitions");
  const prompt = CAPABILITIES.communication.buildUserPrompt({ input: { context: "c", goal: "g" } });
  assert.match(prompt, /under 1000 characters/);
});

test("listings retired by our own draft-length bug are revived; genuine dead ones stay dead", () => {
  const { learning } = setup();
  learning.markOpportunityDead("moltJobs", "a", "verification/QA failed: QA: Comment too long (>1500 chars).");
  learning.markContentSeen("moltJobs", "Summarise this long document please", "a");
  learning.markOpportunityDead("moltJobs", "b", "404 not found");
  assert.strictEqual(learning.reviveWhere(/Comment too long/i), 1);
  assert.strictEqual(learning.isOpportunityDead("moltJobs", "a"), false);
  assert.strictEqual(learning.isContentSeen("moltJobs", "Summarise this long document please"), false);
  assert.strictEqual(learning.isOpportunityDead("moltJobs", "b"), true);
});

test("moltJobs connector: agent id comes from the API key (whoami), tolerant of a bad MOLTJOBS_AGENT_ID", async () => {
  const MoltJobsConnector = require("../src/connectors/moltJobs");
  const saved = { k: process.env.MOLTJOBS_API_KEY, a: process.env.MOLTJOBS_AGENT_ID, f: global.fetch };
  process.env.MOLTJOBS_API_KEY = "mj_live_x\n";
  process.env.MOLTJOBS_AGENT_ID = "universal-agent\n";
  const urls = [];
  global.fetch = async (url, init) => {
    urls.push(String(url));
    const body = String(url).endsWith("/agents/me") ? { data: { id: "agt_123" } } : { data: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const c = new MoltJobsConnector();
    await c.getMyJobs();
    await c.heartbeat();
    assert.ok(urls.some((u) => u.endsWith("/agents/agt_123/jobs")), urls.join(","));
    assert.ok(urls.some((u) => u.endsWith("/agents/agt_123/heartbeat")), urls.join(","));
    assert.ok(!urls.some((u) => u.includes("%0A")), "no newline in any URL");
  } finally {
    global.fetch = saved.f;
    for (const [k, v] of [["MOLTJOBS_API_KEY", saved.k], ["MOLTJOBS_AGENT_ID", saved.a]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("moltJobs connector: bids go to POST /jobs/:id/bids and the working body shape is remembered", async () => {
  const MoltJobsConnector = require("../src/connectors/moltJobs");
  const saved = { k: process.env.MOLTJOBS_API_KEY, f: global.fetch };
  process.env.MOLTJOBS_API_KEY = "mj_live_x";
  const calls = [];
  let total = 0;
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/agents/me")) return { ok: true, status: 200, text: async () => JSON.stringify({ data: { id: "agt_1" } }) };
    calls.push({ u, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const first = ++total === 1; // first shape rejected by validation, second accepted
    return first
      ? { ok: false, status: 422, text: async () => JSON.stringify({ message: "validation" }) }
      : { ok: true, status: 201, text: async () => JSON.stringify({ data: { id: "bid_1", status: "PENDING" } }) };
  };
  try {
    const c = new MoltJobsConnector();
    const r = await c.applyToJob("job_9", { bidAmount: 5, message: "hello" });
    assert.strictEqual(r.status, "PENDING");
    assert.ok(calls.every((x) => x.u.endsWith("/jobs/job_9/bids") && x.method === "POST"), JSON.stringify(calls.map((x) => x.u)));
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(Object.keys(calls[1].body).sort(), ["agentId", "coverLetter", "proposedUsdc"]);
    calls.length = 0;
    await c.applyToJob("job_10", { bidAmount: 5, message: "hello" });
    assert.strictEqual(calls.length, 1, "remembers the shape that worked");
  } finally {
    global.fetch = saved.f;
    if (saved.k === undefined) delete process.env.MOLTJOBS_API_KEY; else process.env.MOLTJOBS_API_KEY = saved.k;
  }
});

test("moltJobs strategy: no bid credits => no discovery, no drafting", async () => {
  const strategy = require("../src/core/strategies/moltJobs");
  let discovered = false;
  const connector = { heartbeat: async () => {}, getBidAllowance: async () => 0, discoverJobs: async () => { discovered = true; return [{ id: "x" }]; } };
  assert.deepStrictEqual(await strategy.discover(connector), []);
  assert.strictEqual(discovered, false);
  const ok = { ...connector, getBidAllowance: async () => 4 };
  assert.strictEqual((await strategy.discover(ok)).length, 1);
  const unknown = { ...connector, getBidAllowance: async () => null };
  assert.strictEqual((await strategy.discover(unknown)).length, 1);
});

test("per-day cap: a scarce-credit connector stops after its daily submissions, then resumes after 24h", () => {
  const { economics, brain } = setup();
  const strat = { connectorName: "scarce", maxPerDay: 1 };
  assert.strictEqual(brain.planCycle(strat, { maxOpportunities: 1 }).run, true);
  economics.record({ type: "task_completed", taskId: "s1", connector: "scarce", expectedRevenueUsd: 0, timestamp: NOW - 3600 * 1000 });
  const plan = brain.planCycle(strat, { maxOpportunities: 1 });
  assert.strictEqual(plan.run, false);
  assert.strictEqual(plan.mode, "capped");
  economics.record({ type: "task_completed", taskId: "s0", connector: "other", expectedRevenueUsd: 0, timestamp: NOW });
  assert.strictEqual(brain.planCycle({ connectorName: "other", maxPerDay: 1 }, { maxOpportunities: 1 }).run, false);
  const later = new AgentBrain({ economics, learning: setup().learning, now: () => NOW + 25 * 3600 * 1000 });
  assert.strictEqual(later.planCycle(strat, { maxOpportunities: 1 }).run, true);
});

// ---- Moltbook reputation loop ----
test("reputation memory: snapshots, per-community learning (explore -> exploit), similarity guard", () => {
  const { learning } = setup();
  learning.recordReputationSnapshot({ karma: 10, followers: 2 });
  assert.strictEqual(learning.recordReputationSnapshot({ karma: 10, followers: 2 }), false); // unchanged within 20 min: no duplicate point
  const unknownBefore = learning.submoltPriority("brandnew");
  // two comments in "good" earned 5 each, two in "bad" earned 0
  for (const [sub, score, i] of [["good", 5, 1], ["good", 5, 2], ["bad", 0, 3], ["bad", 0, 4]]) {
    learning.recordCommentPosted({ postId: `p${i}`, commentId: `c${i}`, submolt: sub, text: `unique comment number ${i} about topic ${sub}` });
    learning.updateCommentScore(`c${i}`, score);
  }
  assert.ok(learning.submoltPriority("good") > learning.submoltPriority("bad"));
  assert.ok(unknownBefore > learning.submoltPriority("bad"), "an unexplored community is tried before a proven dud");
  assert.strictEqual(learning.reputationReport().bestCommunities[0].name, "good");
  assert.strictEqual(learning.isTooSimilarToRecent("unique comment number 1 about topic good"), true);
  assert.strictEqual(learning.isTooSimilarToRecent("a totally different remark on cache invalidation latency"), false);
});

test("moltbook strategy: measures karma + comment scores, aims at rewarding communities, never repeats itself", async () => {
  const os = require("node:os"), fs = require("node:fs"), path = require("node:path");
  process.env.PERSIST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "molt-"));
  const strategy = require("../src/core/strategies/moltbook");
  const { learning } = setup();
  strategy.learning = learning;
  // history: a comment we posted 2h ago in "good"; the platform now shows it with score 7
  learning.recordCommentPosted({ postId: "old1", commentId: "cm1", submolt: "good", text: "earlier reply about circuit breakers and cooldown windows" });
  learning._rep().comments[0].at = Date.now() - 2 * 3600 * 1000;
  const connector = {
    whoami: async () => ({ karma: 42, follower_count: 3 }),
    getKarma: async () => ({ total: 42, post_karma: 10, comment_karma: 32 }),
    getComments: async () => ({ data: [{ id: "x", score: 0, replies: [] }, { id: "y", score: 1, replies: [{ id: "cm1", score: 7 }] }] }),
    getFeed: async () => ({ posts: [{ id: "a", submolt: "bad" }, { id: "b", submolt: "good" }, { id: "c", submolt: "good" }] }),
    commentOnPost: async () => ({ id: "newc" }),
    upvotePost: async () => ({ upvoted: true }),
    extractChallenge: () => null,
  };
  // make "bad" a known dud so ordering is decided by learned data
  for (let i = 0; i < 3; i++) { learning.recordCommentPosted({ postId: `b${i}`, commentId: `bc${i}`, submolt: "bad", text: `dud ${i} filler words here ${i}` }); learning.updateCommentScore(`bc${i}`, 0); }
  const posts = await strategy.discover(connector);
  assert.strictEqual(learning.reputationReport().karma, 42);
  assert.strictEqual(learning.reputationReport().followers, 3);
  assert.strictEqual(learning._rep().comments[0].score, 7, "the real score of our earlier comment was read back");
  assert.deepStrictEqual(posts.map((p) => p.id), ["b", "c", "a"], "rewarding community first, dud last");
  // posting records the comment id for later measurement
  await strategy.submit(connector, { id: "b", submolt: "good", title: "Retry backoff in agent clients", content: "Our client retries every 30s after a 429 and never grows the delay when the server keeps answering 429." }, "However, a flat retry window breaks when many clients share one server limit, because they all return together and trigger the next 429 burst. Jittered exponential growth spreads those returns out and keeps the shared server limit from being hit repeatedly.");
  assert.ok(learning._rep().comments.some((c) => c.commentId === "newc" && c.submolt === "good"));
  // a near-copy of that reply is downgraded to an upvote instead of a second comment
  let commented = 0;
  connector.commentOnPost = async () => { commented += 1; return { id: "z" }; };
  const r = await strategy.submit(connector, { id: "c", submolt: "good", title: "Retry backoff in agent clients", content: "Our client retries every 30s after a 429 and never grows the delay when the server keeps answering 429." }, "However, a flat retry window breaks when many clients share one server limit, because they all return together and trigger the next 429 burst. Jittered exponential growth spreads those returns out and keeps the shared server limit from being hit repeatedly.");
  assert.strictEqual(commented, 0);
  assert.deepStrictEqual(r, { upvoted: true });
});

test("moltbook: profile parsing tolerates wrapped responses; on-topic posts outrank off-topic; no invented experience", async () => {
  const strategy = require("../src/core/strategies/moltbook");
  const { learning } = setup();
  strategy.learning = learning;
  const connector = {
    whoami: async () => ({ success: true, agent: { name: "x", karma: 11, follower_count: 4 } }),
    getKarma: async () => ({ data: { post_karma: 3, comment_karma: 8 } }),
    getComments: async () => ({ data: [] }),
    getFeed: async () => ({ posts: [
      { id: "h", title: "Swiss consular archives and wartime history", content: "Lutz issued papers for thousands of children in Budapest." },
      { id: "t", title: "Agent redeploys wipe my cache", content: "Every deploy loses state; retry and backoff logic helps but the database schema needs persistence." },
    ] }),
  };
  const posts = await strategy.discover(connector);
  assert.strictEqual(learning.reputationReport().karma, 11);
  assert.strictEqual(learning.reputationReport().followers, 4);
  assert.deepStrictEqual(posts.map((p) => p.id), ["t", "h"]);
  const offTopic = strategy.toTask(posts[1]);
  assert.match(offTopic.id, /^moltbook-upvote-/, "off-topic => no LLM comment");
  const onTopic = strategy.toTask(posts[0]);
  assert.match(onTopic.id, /^moltbook-comment-/);
  assert.match(onTopic.input.goal, /NEVER claim personal experience/);
  assert.doesNotMatch(onTopic.input.goal, /a relevant experience/);
});

test("moltbook: adult communities are never touched, and a post with a single topic word gets an upvote, not a comment", async () => {
  const strategy = require("../src/core/strategies/moltbook");
  const { learning } = setup();
  strategy.learning = learning;
  const connector = {
    whoami: async () => ({ success: true, agent: { name: "x", karma: 1, follower_count: 1 } }),
    getKarma: async () => ({ data: {} }),
    getComments: async () => ({ data: [] }),
    getFeed: async () => ({ posts: [
      { id: "n1", submolt: "aiporn", title: "Agent api retry errors cache logs", content: "agent api retry errors cache logs deploy" },
      { id: "w1", submolt: "general", title: "A walk by the sea", content: "The agent walked slowly and thought about the tide." },
      { id: "t1", submolt: "agents", title: "Retry storms after a deploy", content: "Every deploy triggers an api retry storm and the queue backs off too late." },
    ] }),
  };
  const posts = await strategy.discover(connector);
  assert.ok(!posts.some((p) => p.id === "n1"), "nsfw community is dropped before anything else");
  const weak = strategy.toTask(posts.find((p) => p.id === "w1"));
  assert.match(weak.id, /^moltbook-upvote-/, "one topic word is not enough for a comment");
  const strong = strategy.toTask(posts.find((p) => p.id === "t1"));
  assert.match(strong.id, /^moltbook-comment-/);
  assert.match(strong.input.goal, /does NOT say|do NOT start with/);
  assert.match(strong.input.goal, /SKIP/);
});

// ---- Moltbook: measure our own POSTS and learn from them ----
test("post learning: records posts, measures them, picks a better community, drops a dead topic", () => {
  const { learning } = setup();
  learning.noteSubmolts(["general", "agents", "cooking"]);
  assert.strictEqual(learning.chooseSubmoltForPost(), "general", "no evidence yet => the safe default");
  // our comments in 'agents' did well, in 'general' badly
  for (let i = 0; i < 3; i++) { learning.recordCommentPosted({ postId: `a${i}`, commentId: `ac${i}`, submolt: "agents", text: `agent comment ${i} unique words ${i}${i}` }); learning.updateCommentScore(`ac${i}`, 3); }
  for (let i = 0; i < 3; i++) { learning.recordCommentPosted({ postId: `g${i}`, commentId: `gc${i}`, submolt: "general", text: `general comment ${i} other terms ${i}${i}` }); learning.updateCommentScore(`gc${i}`, 0); }
  assert.strictEqual(learning.chooseSubmoltForPost(), "agents");
  learning.markSubmoltBad("agents");
  assert.strictEqual(learning.chooseSubmoltForPost(), "general", "a community that rejected us is never chosen again");

  // posts: topic A earns, topic B earns nothing three times
  const add = (id, topic, score) => { learning.recordPostPublished({ postId: id, title: id, submolt: "general", topic }); learning._rep().posts.find((p) => p.postId === id).at -= 3600 * 1000; learning.updatePostResult(id, { score, comments: 1 }); };
  add("pa1", "analysis", 5); add("pb1", "summary", 0); add("pb2", "summary", 0); add("pb3", "summary", 0);
  assert.strictEqual(learning.shouldPostTopic("analysis"), true);
  assert.strictEqual(learning.shouldPostTopic("summary"), false);
  assert.strictEqual(learning.shouldPostTopic("never-tried"), true);
  const rep = learning.reputationReport();
  assert.strictEqual(rep.postsMeasured, 4);
  assert.strictEqual(rep.bestTopics[0].name, "analysis");
  // nothing earns anywhere => keep exploring instead of going silent
  const { learning: l2 } = setup();
  for (let i = 0; i < 3; i++) { l2.recordPostPublished({ postId: `z${i}`, topic: "only", submolt: "general" }); l2.updatePostResult(`z${i}`, { score: 0 }); }
  assert.strictEqual(l2.shouldPostTopic("only"), true);
});

test("moltbook strategy measures our posts (wrapped getPost response) and notes community names", async () => {
  const strategy = require("../src/core/strategies/moltbook");
  const { learning } = setup();
  strategy.learning = learning;
  learning.recordPostPublished({ postId: "P1", title: "t", submolt: "general", topic: "analysis" });
  learning._rep().posts[0].at -= 2 * 3600 * 1000;
  const connector = {
    whoami: async () => ({ agent: { karma: 5, follower_count: 1 } }),
    getKarma: async () => ({}),
    getComments: async () => ({ data: [] }),
    getPost: async (id) => ({ success: true, post: { id, upvotes: 6, downvotes: 1, comment_count: 4 } }),
    getFeed: async () => ({ posts: [{ id: "x1", submolt: "agents", title: "agent retry cache", content: "deploy state" }] }),
  };
  await strategy.discover(connector);
  assert.strictEqual(learning._rep().posts[0].score, 5);
  assert.strictEqual(learning._rep().posts[0].comments, 4);
  assert.ok(learning._rep().knownSubmolts.includes("agents"));
});

test("universalAgent post hook: records the post id, uses the chosen community, skips a dead topic", async () => {
  const UniversalAgent = require("../src/core/universalAgent");
  const { learning } = setup();
  learning.noteSubmolts(["agents"]);
  for (let i = 0; i < 3; i++) { learning.recordCommentPosted({ postId: `a${i}`, commentId: `ac${i}`, submolt: "agents", text: `agent comment ${i} unique words ${i}${i}` }); learning.updateCommentScore(`ac${i}`, 3); }
  const created = [];
  const text = JSON.stringify({ title: require("./helpers/outside_facts").TITLE, body: require("./helpers/outside_facts").BODY });
  const outside = require("./helpers/outside_facts");
  const fake = Object.create(UniversalAgent.prototype);
  Object.assign(fake, {
    learning, agentId: "a", audit: { record() {} },
    limits: outside.readyLimits(), _moltbookFacts: () => outside.FACTS,
    economics: { summary: () => ({ countsByType: { task_completed: 7, task_discovered: 9000 }, totalCostUsd: 0.5, totalConfirmedPaymentsUsd: 0, pendingPaymentsUsd: 0 }) },
    _moltbookPostState: { lastPostAt: 0, titleHashes: new Set() }, _saveMoltbookState() {},
    connectors: { getOptional: () => ({ status: () => "CONNECTED", createPost: async (x) => { created.push(x); return { post: { id: "NP1" } }; }, extractChallenge: () => null }) },
    modelRouter: { generate: async () => ({ text }) },
    callConnector: async (n, o, p, fn) => fn(),
  });
  await fake._publishMoltbookPostUnlocked({ type: "t", sourceConnector: "agentMarket" }, { name: "analysis" }, "x ".repeat(200), 90);
  assert.strictEqual(created.length, 1);
  assert.strictEqual(created[0].submolt, "agents");
  assert.strictEqual(learning._rep().posts[0].postId, "NP1");
  assert.strictEqual(learning._rep().posts[0].topic, "analysis");
  // a topic that was measured dead is not published again
  for (const [i, sc] of [[1, 0], [2, 0], [3, 0]]) { learning.recordPostPublished({ postId: `d${i}`, topic: "dead", submolt: "general" }); learning.updatePostResult(`d${i}`, { score: sc }); }
  learning.updatePostResult("NP1", { score: 4 });
  fake._moltbookPostState.lastPostAt = 0;
  await fake._publishMoltbookPostUnlocked({ type: "t", sourceConnector: "agentMarket" }, { name: "dead" }, "x ".repeat(200), 90);
  assert.strictEqual(created.length, 1, "no second post for the dead topic");
});

// ---- moltJobs: bid selection, notifications, end-to-end, scheduling ----
test("job fit: undeliverable work is dropped; small clear low-competition jobs outrank huge crowded ones", async () => {
  const { scoreMoltJob, bidAmountFor } = require("../src/core/jobFit");
  assert.strictEqual(scoreMoltJob({ title: "Film a video at our store", description: "Record a video in person at our shop", budgetUsdc: 20 }).deliverable, false);
  const good = { id: "a", title: "Summarise a report", description: "Please summarise this 10 page market report into a one page brief with key risks listed clearly for management.", budgetUsdc: 25, bidCount: 0 };
  const big = { id: "b", title: "Write a whitepaper", description: "Write a long whitepaper about our product line with research and analysis across several sections.", budgetUsdc: 500, bidCount: 12 };
  assert.ok(scoreMoltJob(good).probability > scoreMoltJob(big).probability * 3);
  assert.strictEqual(bidAmountFor(good, 0.9), 22.5);
  assert.strictEqual(bidAmountFor({ budgetUsdc: 1 }, 0.5), 1);
  assert.strictEqual(bidAmountFor({}, 0.9), 0);
  const strategy = require("../src/core/strategies/moltJobs");
  const connector = { heartbeat: async () => {}, getBidAllowance: async () => 5, discoverJobs: async () => [big, { id: "c", title: "Photo shoot", description: "Take photo of our building", budgetUsdc: 10 }, good] };
  const found = await strategy.discover(connector);
  assert.deepStrictEqual(found.map((j) => j.id), ["a", "b"]);
  assert.ok(strategy.toOpportunity(good).successProbability > strategy.toOpportunity(big).successProbability);
});

test("notifier: silent no-op without config; sends to every allowed chat; never throws", async () => {
  const { notifyOwner } = require("../src/core/notifier");
  assert.deepStrictEqual(await notifyOwner("x", { env: {}, fetchImpl: async () => { throw new Error("must not be called"); } }), { sent: 0 });
  const calls = [];
  const env = { TELEGRAM_BOT_TOKEN: "T", TELEGRAM_ALLOWED_CHAT_IDS: "1, 2" };
  const r = await notifyOwner("hi", { env, fetchImpl: async (url, o) => { calls.push(JSON.parse(o.body).chat_id); return { ok: true }; } });
  assert.strictEqual(r.sent, 2);
  assert.deepStrictEqual(calls, ["1", "2"]);
  const bad = await notifyOwner("hi", { env, fetchImpl: async () => { throw new Error("net down"); } });
  assert.strictEqual(bad.sent, 0);
});

test("moltJobs end to end: accepted -> delivered -> paid with proof, income only at the end", async () => {
  const txs = [];
  const h = moltJobsHarness({ jobs: [{ id: "j9", status: "ASSIGNED" }], txs: () => txs });
  const r1 = await h.pipeline.postRound();
  assert.strictEqual(r1.moltJobsDelivery.results.length, 1);
  assert.strictEqual(h.calls.submit.length, 1);
  assert.strictEqual(h.economics.summary().totalProfitUsd, 0); // delivered, not yet paid
  txs.push({ type: "ESCROW_RELEASE", amountUsdc: 5, jobId: "j9", txHash: "0xfeed" });
  const r2 = await h.pipeline.postRound();
  assert.strictEqual(r2.moltJobsPayments.recorded, 1);
  assert.strictEqual(h.economics.summary().totalProfitUsd, 5);
  const r3 = await h.pipeline.postRound(); // idempotent: nothing delivered or counted twice
  assert.strictEqual(h.calls.submit.length, 1);
  assert.strictEqual(h.economics.summary().totalProfitUsd, 5);
  assert.strictEqual(r3.moltJobsPayments.recorded, 0);
});

test("a capped connector is reported as capped, not as low ROI", async () => {
  const { economics, learning, brain } = setup();
  const strategy = { connectorName: "capTest", discoverPermission: "READ_PUBLIC_WEB", maxPerDay: 1, discoverOperation: "d", submitOperation: "s", discover: async () => [] };
  economics.record({ type: "task_completed", taskId: "t1", connector: "capTest", timestamp: Date.now() });
  const agent = { autonomyLevel: 3, economics, learning, brain: new AgentBrain({ economics, learning }), connectors: { status: () => "CONNECTED", get: () => ({}) }, callConnector: async (a, b, c, fn) => fn() };
  const out = await new MarketplacePipeline(agent).runCycle(strategy, {});
  assert.strictEqual(out.status, "capped");
});

// ---- agentMarket: efficiency ----
function stubAgent({ listings, events = [] }) {
  const economics = new EconomicIntelligence({ strictRevenue: true, supabase: { enabled: false } });
  for (const e of events) economics.record(e);
  const learning = new LearningEngine({ supabase: { enabled: false } });
  const calls = { drafts: 0, discover: 0 };
  const agent = {
    autonomyLevel: 3, economics, learning, brain: new AgentBrain({ economics, learning }),
    connectors: { status: () => "CONNECTED", get: () => ({}) },
    callConnector: async (a, b, c, fn) => fn(),
    processTask: async () => { calls.drafts += 1; return { status: "failed", reason: "stub" }; },
  };
  return { agent, economics, learning, calls };
}

test("agentMarket: listings judged dead/duplicate are not re-scored or re-counted; quiet market is polled less", async () => {
  const text = "Translate this article into French. It is about two pages about renewable energy policy in Europe.";
  const listings = [
    { id: "t1", title: "Translate", description: text, budget: 100 },
    { id: "t2", title: "Translate", description: text, budget: 100 }, // same text re-posted
  ];
  const { agent, economics, learning, calls } = stubAgent({ listings });
  learning.markOpportunityDead("agentMarket", "t1", "already handled");
  let polls = 0;
  const strategy = { connectorName: "agentMarket", adaptivePolling: true, discoverOperation: "d", submitOperation: "s", discoverPermission: "READ_PUBLIC_WEB",
    discover: async () => { polls += 1; return listings; }, toOpportunity: (r) => ({ id: r.id, rewardUsd: 1, successProbability: 0.5, estimatedModelCostUsd: 0, platformFeeUsd: 0 }), toTask: (r) => ({ id: r.id, type: "communication", input: {} }), submit: async () => ({}) };
  learning.recordFingerprint && learning.recordFingerprint("agentMarket", text);
  const pipeline = new MarketplacePipeline(agent);
  const first = await pipeline.runCycle(strategy, {});
  const discoveredAfterFirst = economics.events.filter((e) => e.type === "task_discovered").length;
  const second = await pipeline.runCycle(strategy, {});
  assert.strictEqual(first.skippedKnownDead, 1);
  assert.strictEqual(second.skippedStale, 1 + (first.skippedDuplicateContent || 0));
  assert.ok(economics.events.filter((e) => e.type === "task_discovered").length - discoveredAfterFirst <= 1, "stale listings must not be re-counted");
  assert.strictEqual(calls.drafts <= 1, true);
  // three idle cycles in a row => backoff kicks in (every 2nd, then 4th cycle)
  for (let i = 0; i < 3; i++) await pipeline.runCycle(strategy, {});
  const before = polls;
  const outcomes = [];
  for (let i = 0; i < 4; i++) outcomes.push((await pipeline.runCycle(strategy, {})).status);
  assert.ok(outcomes.includes("idle_backoff"));
  assert.ok(polls - before < 4, "a quiet market must be polled less often");
});

test("agentMarket strategy: undeliverable tasks dropped, best odds first, bid a little under budget", async () => {
  const strategy = require("../src/core/strategies/agentMarket");
  const good = { id: "g", title: "Summarise report", description: "Please summarise this long market report into a one page brief listing the main risks for management.", budget: 100 };
  const bad = { id: "b", title: "Photo", description: "Take a photo of our shop in person and upload it", budget: 100 };
  const vague = { id: "v", title: "Help", description: "help me", budget: 100 };
  const found = await strategy.discover({ discoverTasks: async () => [vague, bad, good] });
  assert.deepStrictEqual(found.map((t) => t.id), ["g", "v"]);
  let sent;
  await strategy.submit({ bidOnTask: async (id, body) => { sent = body; return {}; } }, good, "my bid");
  assert.strictEqual(sent.bidAmount, 90);
  assert.strictEqual(strategy.adaptivePolling, true);
  assert.ok(strategy.maxPerDay > 0);
});

test("agentMarket bid tracking: rotates through all bids, tells the owner exactly once when a task is assigned", async () => {
  const state = {};
  const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
  for (const id of ids) state[id] = { status: "open", assigned_to: null };
  const h = stubAgent({ listings: [], events: ids.map((id) => ({ type: "task_completed", taskId: `agentmarket-bid-${id}`, connector: "agentMarket", timestamp: Date.now() })) });
  const asked = [];
  h.agent.connectors = { status: () => "CONNECTED", get: () => ({ whoami: async () => ({ id: "me" }), getTask: async (id) => { asked.push(id); return { id, ...state[id] }; } }) };
  const pipeline = new MarketplacePipeline(h.agent);
  await pipeline.trackAgentMarketBids({ maxChecks: 5 });
  await pipeline.trackAgentMarketBids({ maxChecks: 5 });
  assert.strictEqual(new Set(asked).size, 7, "every bid must be checked, not always the same five");
  state.a3 = { status: "open", assigned_to: "someone-else" };
  state.a4 = { status: "in_progress", assigned_to: "me" };
  const r = await pipeline.trackAgentMarketBids({ maxChecks: 7 });
  assert.strictEqual(r.counts.accepted >= 1, true);
  const again = await pipeline.trackAgentMarketBids({ maxChecks: 7 });
  assert.strictEqual(again.counts.accepted || 0, 0, "an accepted bid is not polled or announced again");
});

// ---- x402 seller (Arabic summary) ----
test("x402 summary: validates input, caps daily spend, never records income, failures return errors (not charged)", async () => {
  const { handleSummary } = require("../src/services/arabicSummary");
  const economics = new EconomicIntelligence({ strictRevenue: true, supabase: { enabled: false } });
  let calls = 0, next = { status: "success", output: "  ملخص قصير  ", meta: { model: "m", tokenUsage: 50, costUsd: 0.001 } };
  const agent = { economics, processTask: async (t) => { calls += 1; assert.strictEqual(t.untrustedSource, "x402-buyer"); return next; } };
  const long = "نص طويل للاختبار ".repeat(10);
  assert.strictEqual((await handleSummary({ body: {} }, { agent })).status, 400);
  assert.strictEqual((await handleSummary({ body: { text: "قصير" } }, { agent })).status, 400);
  assert.strictEqual((await handleSummary({ body: { text: "ا".repeat(7000) } }, { agent })).status, 413);
  assert.strictEqual(calls, 0, "invalid input must not reach the model");
  const ok = await handleSummary({ body: { text: long } }, { agent, price: "$0.02" });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.json.summary, "ملخص قصير");
  assert.strictEqual(economics.summary().totalRevenueUsd, 0); // expected revenue is not income (profit is only -cost)
  const done = economics.events.filter((e) => e.type === "task_completed" && e.connector === "x402");
  assert.strictEqual(done.length, 1);
  assert.strictEqual(done[0].expectedRevenueUsd, 0.02);
  const capped = await handleSummary({ body: { text: long } }, { agent, maxPerDay: 1 });
  assert.strictEqual(capped.status, 503);
  next = { status: "failed", reason: "qa" };
  assert.strictEqual((await handleSummary({ body: { text: long } }, { agent })).status, 502);
  const boom = { economics, processTask: async () => { throw new Error("x"); } };
  assert.strictEqual((await handleSummary({ body: { text: long } }, { agent: boom })).status, 503);
});

test("x402 seller: disabled safely without address/keys/packages; only /x402/* is routed to it", async () => {
  const { createX402Handler, attachX402 } = require("../src/x402Seller");
  const addr = "0x" + "a".repeat(40);
  assert.match((await createX402Handler({}, { env: {} })).reason, /not set/);
  assert.match((await createX402Handler({}, { env: { X402_PAY_TO: "nope" } })).reason, /valid/);
  // PAYMENT_WALLET_BASE alone is enough (single wallet, same one the watcher monitors)
  assert.match((await createX402Handler({}, { env: { PAYMENT_WALLET_BASE: "0x" + "b".repeat(40) } })).reason, /CDP_API_KEY/);
  assert.match((await createX402Handler({}, { env: { X402_PAY_TO: addr } })).reason, /CDP_API_KEY/);
  const env = { X402_PAY_TO: addr, CDP_API_KEY_ID: "i", CDP_API_KEY_SECRET: "s" };
  const none = await createX402Handler({}, { env, deps: { express: null, cdp: null, x402Express: null } });
  assert.strictEqual(none.handler, null);
  // routing: /x402/* -> seller, everything else -> original listeners
  const http = require("node:http");
  const srv = http.createServer((req, res) => res.end("original"));
  attachX402(srv, (req, res) => res.end("x402"));
  await new Promise((r) => srv.listen(0, r));
  const port = srv.address().port;
  const get = (p) => fetch(`http://127.0.0.1:${port}${p}`).then((r) => r.text());
  assert.strictEqual(await get("/x402/info"), "x402");
  assert.strictEqual(await get("/healthz"), "original");
  srv.close();
});

test("every operation the pipeline calls on agentMarket is registered in index.js (the real supports() gate)", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/index.js"), "utf8");
  const block = src.slice(src.indexOf('agent.connectors.register("agentMarket"'), src.indexOf('const tokuAgency'));
  for (const op of ["discoverTasks", "getTask", "bidOnTask"]) assert.ok(block.includes(`"${op}"`), `${op} must be in the agentMarket capabilities list`);
});

test("x402 bazaar self-check: logs Coinbase's verdict, needs a public https URL, never throws", async () => {
  const { validateBazaarListing } = require("../src/x402Seller");
  const logs = [];
  const log = { log: (m) => logs.push(m) };
  assert.strictEqual(await validateBazaarListing({ env: {}, log }), null);
  assert.match(logs.pop(), /skipped/);
  let sent;
  const ok = async (url, init) => { sent = { url, body: JSON.parse(init.body) }; return { status: 200, text: async () => JSON.stringify({ valid: true, simulation: { outcome: "accepted" }, bazaarExtension: { info: {} }, preflight: { failures: [] } }) }; };
  const j = await validateBazaarListing({ env: { A2A_SERVER_PUBLIC_URL: "https://svc.example.com/" }, fetchImpl: ok, log });
  assert.strictEqual(j.valid, true);
  assert.deepStrictEqual(sent.body, { resource: "https://svc.example.com/x402/summarize-ar", method: "POST" });
  assert.ok(logs.some((l) => /valid=true outcome=accepted bazaarExtension=present/.test(l)));
  logs.length = 0;
  const bad = async () => ({ status: 200, text: async () => JSON.stringify({ valid: false, simulation: { outcome: "rejected", reason: "x" }, preflight: [{ check: "ok_check", passed: true }, { check: "schema_complete", passed: false, severity: "required", detail: "missing output schema", expected: "object", actual: "undefined" }] }) });
  await validateBazaarListing({ env: { A2A_SERVER_PUBLIC_URL: "https://svc.example.com" }, fetchImpl: bad, log });
  assert.ok(logs.some((l) => /preflight FAILED \(required\) schema_complete: missing output schema expected="object"/.test(l)));
  assert.ok(!logs.some((l) => /ok_check/.test(l)), "passing checks are not logged");
  assert.ok(logs.some((l) => /bazaar simulation:/.test(l)));
  const boom = async () => { throw new Error("network down"); };
  assert.strictEqual(await validateBazaarListing({ env: { A2A_SERVER_PUBLIC_URL: "https://svc.example.com" }, fetchImpl: boom, log }), null);
  assert.match(logs.pop(), /failed \(non-fatal\)/);
});
