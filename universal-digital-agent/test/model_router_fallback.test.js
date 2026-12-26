"use strict";
const test = require("node:test");
const assert = require("node:assert");
const ModelRouter = require("../src/core/modelRouter");

function withEnv(env, fn) {
  const old = {};
  for (const k of Object.keys(env)) { old[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try { return fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
}
const names = (r, opts) => r._clientsForTier("default", opts).map((c) => c.constructor.name);

test("OpenRouter is the LAST provider and is skipped for tool calls", () => {
  const r = new ModelRouter();
  assert.deepStrictEqual(names(r), ["GroqClient", "GeminiClient", "GrokClient", "OpenRouterClient"]);
  assert.ok(!names(r, { requireTools: true }).includes("OpenRouterClient"));
});

test("it is used only when earlier providers fail, and only when a key exists", async () => {
  const r = new ModelRouter();
  const calls = [];
  const fake = (name, { configured = true, fail = false } = {}) => ({ constructor: { name }, isConfigured: configured, model: "m", generate: async () => { calls.push(name); if (fail) throw new Error("Rate limit reached ... requests per day"); return { text: name }; } });
  r._clientsForTier = () => [fake("GroqClient", { fail: true }), fake("GeminiClient", { fail: true }), fake("GrokClient", { configured: false }), fake("OpenRouterClient")];
  const out = await r.generate("s", "u");
  assert.strictEqual(out.provider, "OpenRouterClient");
  assert.deepStrictEqual(calls, ["GroqClient", "GeminiClient", "OpenRouterClient"]);
  r._clientsForTier = () => [fake("GroqClient"), fake("OpenRouterClient")];
  calls.length = 0;
  assert.strictEqual((await r.generate("s", "u")).provider, "GroqClient");
  assert.deepStrictEqual(calls, ["GroqClient"], "OpenRouter not touched while Groq works");
  r._clientsForTier = () => [fake("GroqClient", { fail: true }), fake("OpenRouterClient", { configured: false })];
  await assert.rejects(() => r.generate("s", "u"), /No LLM provider could fulfill/);
});

test("opts.provider pins one provider (evaluation never touches the live agent's provider)", async () => {
  const r = new ModelRouter();
  const calls = [];
  const fake = (name) => ({ constructor: { name }, isConfigured: true, model: "m", generate: async () => { calls.push(name); return { text: "ok" }; } });
  r._clientsForTier = () => [fake("GroqClient"), fake("GeminiClient"), fake("OpenRouterClient")];
  const out = await r.generate("s", "u", "default", { provider: "openrouter" });
  assert.strictEqual(out.provider, "OpenRouterClient");
  assert.deepStrictEqual(calls, ["OpenRouterClient"]);
});

test("a provider that answers with EMPTY text counts as a failure and the next provider is tried", async () => {
  const r = new ModelRouter();
  const calls = [];
  const fake = (name, text) => ({ constructor: { name }, isConfigured: true, model: "m", generate: async () => { calls.push(name); return { text }; } });
  r._clientsForTier = () => [fake("GroqClient", "   "), fake("OpenRouterClient", "OK")];
  const out = await r.generate("s", "u");
  assert.strictEqual(out.provider, "OpenRouterClient");
  assert.deepStrictEqual(calls, ["GroqClient", "OpenRouterClient"]);
  r._clientsForTier = () => [fake("GroqClient", ""), fake("OpenRouterClient", "")];
  await assert.rejects(() => r.generate("s", "u"), /returned empty text/);
});
