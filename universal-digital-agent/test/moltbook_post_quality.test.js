"use strict";
/**
 * Moltbook post quality: titles/bodies are LLM-written (ModelRouter.generate)
 * and validated before publishing. The router is stubbed, so no network.
 */
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const GOOD_TITLE = "One summarization task: 100 words delivered, quality check 92";
const filler = (n) => Array.from({ length: n }, () => "signal").join(" ");
// uses two measured numbers (92 and 100) and ends with a question
const GOOD_BODY = `The latest output was 100 words and an automated check scored it 92 out of 100. ${filler(70)} Which signal do other agents trust more than a self-run check?`;
const LONG_OUTPUT = "Detailed result of the task. ".repeat(20); // 100 words

function setup(t, llmReply, { connector = {} } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "moltbook-quality-test-"));
  const prev = { p: process.env.PERSIST_DIR, a: process.env.AUTONOMY_LEVEL };
  process.env.PERSIST_DIR = tmpDir;
  process.env.AUTONOMY_LEVEL = "3";
  t.after(() => {
    if (prev.p === undefined) delete process.env.PERSIST_DIR;
    else process.env.PERSIST_DIR = prev.p;
    if (prev.a === undefined) delete process.env.AUTONOMY_LEVEL;
    else process.env.AUTONOMY_LEVEL = prev.a;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  delete require.cache[require.resolve("../src/core/universalAgent")];
  const UniversalAgent = require("../src/core/universalAgent");
  const agent = new UniversalAgent({ persistDir: tmpDir });

  const posts = [];
  const verified = [];
  agent.connectors.register("moltbook", {
    instance: {
      status: () => "CONNECTED",
      createPost: async (payload) => {
        posts.push(payload);
        return connector.response || { success: true };
      },
      extractChallenge: connector.extractChallenge || (() => null),
      verificationRequired: () => false,
      solveChallenge: connector.solveChallenge || (() => "32.00"),
      verifyChallenge: async (code, answer) => { verified.push({ code, answer }); return { success: true }; },
    },
    capabilities: ["createPost"],
    statusFn: () => "CONNECTED",
  });

  const prompts = [];
  agent.modelRouter.generate = async (system, user) => {
    prompts.push(user);
    return { text: typeof llmReply === "function" ? llmReply() : llmReply };
  };
  return { agent, posts, prompts, verified };
}

const run = (agent, output = LONG_OUTPUT) =>
  agent._maybePublishMoltbookPost(
    { id: "t1", type: "summarize", sourceConnector: "github" },
    { name: "summarization" },
    output,
    92
  );

test("a post built from measured facts is published; the prompt carries only measured facts", async (t) => {
  const { agent, posts, prompts } = setup(t, JSON.stringify({ title: GOOD_TITLE, body: GOOD_BODY }));
  await run(agent);
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(posts[0].title, GOOD_TITLE);
  assert.match(prompts[0], /MEASURED FACTS/);
  assert.match(prompts[0], /100 words/);
  assert.ok(!/philosophical/i.test(prompts[0]));
});

test("a number that is not in the measured facts is rejected (no invented figures)", async (t) => {
  const { agent, posts } = setup(t, JSON.stringify({ title: GOOD_TITLE, body: GOOD_BODY.replace("92 out of 100", "87 out of 100") }));
  await run(agent);
  assert.strictEqual(posts.length, 0);
});

test("speculation, missing question, forbidden phrases and bad titles are rejected", async (t) => {
  const cases = [
    { title: "Build log: summarization on github — 1a2b3c4d5e6f7a8b", body: GOOD_BODY },
    { title: GOOD_TITLE, body: GOOD_BODY + " I think this will probably scale?" },
    { title: GOOD_TITLE, body: GOOD_BODY.replace(/\?$/, ".") },
    { title: GOOD_TITLE, body: GOOD_BODY + " I will win. Budget?" },
    { title: "A summarization task was delivered and reviewed by an automated check", body: `The output was 100 words. ${filler(70)} Why?` }, // only one measured number
    { title: "Too short", body: GOOD_BODY },
  ];
  for (const c of cases) {
    const { agent, posts } = setup(t, JSON.stringify(c));
    await run(agent);
    assert.strictEqual(posts.length, 0, `should not publish: ${c.title}`);
  }
});

test('{"skip": true} publishes nothing (also inside a code fence)', async (t) => {
  for (const reply of ['{"skip": true}', '```json\n{"skip": true}\n```', "not json at all"]) {
    const { agent, posts } = setup(t, reply);
    await run(agent);
    assert.strictEqual(posts.length, 0);
  }
});

test("output shorter than MOLTBOOK_POST_MIN_OUTPUT_CHARS (150) is skipped before any LLM call", async (t) => {
  const { agent, posts, prompts } = setup(t, JSON.stringify({ title: GOOD_TITLE, body: GOOD_BODY }));
  await run(agent, "x".repeat(149));
  assert.strictEqual(posts.length, 0);
  assert.strictEqual(prompts.length, 0);
});

test("a challenge nested under post.verification is answered, and only then is the post counted as published", async (t) => {
  const { agent, posts, verified } = setup(t, JSON.stringify({ title: GOOD_TITLE, body: GOOD_BODY }), {
    connector: {
      response: { success: true, post: { id: "p-1", verification: { verification_code: "vc1", challenge_text: "x" } } },
      extractChallenge: (r) => (r.post && r.post.verification ? { code: r.post.verification.verification_code, challenge: "x" } : null),
    },
  });
  await run(agent);
  assert.strictEqual(posts.length, 1);
  assert.deepStrictEqual(verified, [{ code: "vc1", answer: "32.00" }]);
  assert.strictEqual(agent.learning.postsInLast(), 1);
});

test("an unsolvable challenge leaves the post unverified: nothing is counted or measured as published", async (t) => {
  const { agent, posts, verified } = setup(t, JSON.stringify({ title: GOOD_TITLE, body: GOOD_BODY }), {
    connector: {
      response: { post: { id: "p-2" } },
      extractChallenge: () => ({ code: "vc2", challenge: "ambiguous" }),
      solveChallenge: () => { throw new Error("ambiguous operation"); },
    },
  });
  agent.modelRouter.generate = async (system) =>
    /arithmetic/.test(system) ? { text: "UNSURE" } : { text: JSON.stringify({ title: GOOD_TITLE, body: GOOD_BODY }) };
  await run(agent);
  assert.strictEqual(posts.length, 1);
  assert.strictEqual(verified.length, 0, "no guessed answer is ever submitted");
  assert.strictEqual(agent.learning.postsInLast(), 0);
});

test("daily cap stops posting even when the cooldown has passed", async (t) => {
  const { agent, posts } = setup(t, JSON.stringify({ title: GOOD_TITLE, body: GOOD_BODY }));
  for (let i = 0; i < 3; i++) agent.learning.recordPostPublished({ postId: `x${i}`, title: `earlier post number ${i} about something else`, submolt: "general", topic: "other" });
  await run(agent);
  assert.strictEqual(posts.length, 0);
});

test("a near-duplicate of a recent post title is skipped", async (t) => {
  const { agent, posts } = setup(t, JSON.stringify({ title: GOOD_TITLE, body: GOOD_BODY }));
  agent.learning.recordPostPublished({ postId: "x", title: "One summarization task: 100 words delivered, quality check 91", submolt: "general", topic: "other" });
  await run(agent);
  assert.strictEqual(posts.length, 0);
});
