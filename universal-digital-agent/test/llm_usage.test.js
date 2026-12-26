"use strict";
const test = require("node:test");
const assert = require("node:assert");
const ModelRouter = require("../src/core/modelRouter");
const llmUsage = require("../src/core/llmUsage");

const fake = (name, { fail = false, tokens = 10 } = {}) => ({ constructor: { name }, isConfigured: true, model: "m", generate: async () => { if (fail) throw new Error("rate limit"); return { text: "x", usage: { totalTokens: tokens } }; } });

test("every provider attempt is counted per source, with failures separate", async () => {
  llmUsage.reset();
  const r = new ModelRouter();
  r._clientsForTier = () => [fake("GroqClient", { fail: true }), fake("GeminiClient", { tokens: 25 })];
  await r.generate("s", "u", "default", { source: "task:tokuAgency" });
  await r.generate("s", "u", "default", { source: "qa" });
  const snap = llmUsage.snapshot();
  assert.strictEqual(snap.totalAttempts, 4);
  const toku = snap.rows.find((x) => x.source === "task:tokuAgency");
  assert.strictEqual(toku.ok, 1);
  assert.strictEqual(toku.failed, 1);
  assert.strictEqual(toku.tokens, 25);
  assert.deepStrictEqual(toku.byProvider, { GroqClient: 1, GeminiClient: 1 });
});

test("an unlabelled call is still counted, and a hostile label is neutralised", async () => {
  llmUsage.reset();
  const r = new ModelRouter();
  r._clientsForTier = () => [fake("GroqClient")];
  await r.generate("s", "u");
  await r.generate("s", "u", "default", { source: "<b>x</b>\n".repeat(20) });
  const rows = llmUsage.snapshot().rows;
  assert.ok(rows.find((x) => x.source === "unlabelled"));
  assert.ok(rows.every((x) => /^[\w:.-]+$/.test(x.source) && x.source.length <= 60));
});

test("counting does not change what generate returns", async () => {
  llmUsage.reset();
  const r = new ModelRouter();
  r._clientsForTier = () => [fake("GroqClient")];
  const out = await r.generate("s", "u", "default", { source: "qa" });
  assert.strictEqual(out.provider, "GroqClient");
  assert.strictEqual(out.text, "x");
});
