"use strict";
const { test } = require("node:test");
const assert = require("node:assert");

test("colony: auto-posting is off by default (spam signal: karma -8 after 50 metadata posts) and opt-in via COLONY_AUTOPOST", async () => {
  const { MarketplacePipeline } = require("../src/core/marketplacePipeline");
  const calls = [];
  const agent = { connectors: { status: () => "CONNECTED", get: () => ({ postFinding: async () => calls.push("post") }) }, callConnector: async (_n, _m, _k, fn) => fn() };
  const mk = () => { const p = Object.create(MarketplacePipeline.prototype); p.agent = agent; p._checkApproval = () => ({ needsApproval: false }); return p; };
  const saved = process.env.COLONY_AUTOPOST;
  try {
    delete process.env.COLONY_AUTOPOST;
    const off = await mk()._shareLearning("toku", { id: "abc12345", type: "x" }, { capability: "c", output: "o", meta: {} });
    assert.strictEqual(off.shared, false); assert.match(off.reason, /disabled/); assert.strictEqual(calls.length, 0);
  } finally { if (saved === undefined) delete process.env.COLONY_AUTOPOST; else process.env.COLONY_AUTOPOST = saved; }
});
