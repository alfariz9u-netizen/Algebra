"use strict";
const { test } = require("node:test");
const assert = require("node:assert");

delete require.cache[require.resolve("../src/core/universalAgent")];
delete require.cache[require.resolve("../src/core/marketplacePipeline")];
const UniversalAgent = require("../src/core/universalAgent");
const MarketplacePipeline = require("../src/core/marketplacePipeline");

function buildAgentWithFakeColony(postFindingImpl) {
  process.env.AUTONOMY_LEVEL = "3"; // PUBLISH must not need human approval for this test
  process.env.PERSIST_DIR = require("node:fs").mkdtempSync(
    require("node:path").join(require("node:os").tmpdir(), "colony-429-test-")
  );
  const agent = new UniversalAgent({ persistDir: process.env.PERSIST_DIR });
  agent.connectors.register("colony", {
    instance: { postFinding: postFindingImpl },
    capabilities: ["searchPosts", "postFinding", "commentOnPost", "sendMessage"],
    statusFn: () => "CONNECTED",
  });
  return agent;
}

test("REAL BUG (production evidence 2026-09-30): a 429 from Moltbook's auto-post must engage the cooldown, not leave it free to retry instantly", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "moltbook-429-test-"));
  const prevPersist = process.env.PERSIST_DIR;
  process.env.PERSIST_DIR = tmpDir; // isolate from the real ./data and from other tests
  process.env.AUTONOMY_LEVEL = "3";
  delete require.cache[require.resolve("../src/core/universalAgent")];
  const UA = require("../src/core/universalAgent");
  const agent = new UA({ persistDir: tmpDir });
  require("./helpers/outside_facts").allowPosts(agent);

  // Post text is LLM-written now; stub the router so the test stays offline.
  agent.modelRouter.generate = async () => ({
    text: JSON.stringify({
      title: require("./helpers/outside_facts").TITLE,
      body: require("./helpers/outside_facts").BODY,
    }),
  });

  let createPostCalls = 0;
  const fakeMoltbook = {
    status: () => "CONNECTED",
    createPost: async () => {
      createPostCalls += 1;
      const err = new Error(
        'Moltbook POST /posts failed: 429 {"statusCode":429,"message":"Rate limit exceeded","remaining":0,"reset_at":"2026-09-30T00:43:42.000Z","retry_after_seconds":42}'
      );
      throw err;
    },
    extractChallenge: () => null,
  };
  agent.connectors.register("moltbook", {
    instance: fakeMoltbook,
    capabilities: ["getFeed", "commentOnPost", "createPost", "upvotePost"],
    statusFn: () => "CONNECTED",
  });

  const longOutput = "x".repeat(400); // must clear MOLTBOOK_POST_MIN_OUTPUT_CHARS
  const task1 = { id: "task-a", type: "summarize", sourceConnector: "github" };
  const capability = { name: "summarization" };

  await agent._maybePublishMoltbookPost(task1, capability, longOutput, 90);
  assert.strictEqual(createPostCalls, 1);

  // A second, different completed task moments later — before this fix,
  // lastPostAt was never updated on failure, so this would immediately
  // re-attempt and re-fail against the real (still rate-limited) server.
  const task2 = { id: "task-b", type: "summarize", sourceConnector: "openTask" };
  await agent._maybePublishMoltbookPost(task2, capability, longOutput + " different content entirely", 90);
  assert.strictEqual(createPostCalls, 1, "the cooldown must block the second attempt locally instead of hitting the real API again");

  if (prevPersist === undefined) delete process.env.PERSIST_DIR;
  else process.env.PERSIST_DIR = prevPersist;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("SAME BUG, found on a second pass: strategies/openTask.js also permanently blacklisted a task on a transient submitBid failure", async () => {
  delete require.cache[require.resolve("../src/core/strategies/openTask")];
  const openTaskStrategy = require("../src/core/strategies/openTask");

  const raw = { id: `audit-opentask-${Date.now()}`, budgetAmount: 50, updatedAt: new Date().toISOString() };
  let submitCalls = 0;
  const flakyConnector = {
    discoverTasks: async () => [raw],
    submitBid: async () => {
      submitCalls += 1;
      if (submitCalls === 1) throw new Error("502 Bad Gateway");
      return { success: true, bidId: "bid-1" };
    },
  };

  await assert.rejects(() => openTaskStrategy.submit(flakyConnector, raw, "proposal text"));

  const discovered = await openTaskStrategy.discover(flakyConnector);
  assert.ok(
    discovered.some((t) => t.id === raw.id),
    "task must still be discoverable after a transient (non-permanent) submitBid failure"
  );

  const result = await openTaskStrategy.submit(flakyConnector, raw, "proposal text");
  assert.strictEqual(result.success, true);
});
