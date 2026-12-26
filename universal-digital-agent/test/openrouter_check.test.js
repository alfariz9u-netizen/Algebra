"use strict";
const test = require("node:test");
const assert = require("node:assert");
const OpenRouterClient = require("../src/llm/openRouterClient");

test("checkKey reports health without leaking the key or its label", async () => {
  const c = new OpenRouterClient({ apiKey: "sk-or-v1-SECRETSECRETSECRET" });
  const ok = async (url, opts) => { assert.ok(url.endsWith("/key")); assert.ok(opts.headers.Authorization.includes("SECRET")); return { ok: true, status: 200, json: async () => ({ data: { label: "sk-or-v1-SEC...RET", usage: 0.1, limit: null, limit_remaining: null, is_free_tier: true } }) }; };
  const r = await c.checkKey(ok);
  assert.strictEqual(r.valid, true); assert.strictEqual(r.isFreeTier, true);
  assert.ok(!JSON.stringify(r).includes("SEC"), "no key material in the result");
  const bad = await c.checkKey(async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "No auth credentials found" } }) }));
  assert.deepStrictEqual([bad.valid, bad.status], [false, 401]);
  const net = await c.checkKey(async () => { throw new Error("fetch failed"); });
  assert.strictEqual(net.valid, null);
  assert.deepStrictEqual(await new OpenRouterClient({ apiKey: "" }).checkKey(), { configured: false });
});
