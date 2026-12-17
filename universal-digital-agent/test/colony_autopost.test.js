"use strict";
const { test } = require("node:test");
const assert = require("node:assert");

test("colony: task reports are never posted publicly (spam signal: karma -8 after 50 metadata posts), even with COLONY_AUTOPOST set", async () => {
  const { MarketplacePipeline } = require("../src/core/marketplacePipeline");
  const { PlatformLimits } = require("../src/core/platformLimits");
  const calls = [];
  const limits = new PlatformLimits({});
  const agent = { limits, connectors: { status: () => "CONNECTED", get: () => ({ postFinding: async () => calls.push("post") }) }, callConnector: async (_n, _m, _k, fn) => fn() };
  const p = Object.create(MarketplacePipeline.prototype); p.agent = agent; p._checkApproval = () => ({ needsApproval: false });
  const saved = process.env.COLONY_AUTOPOST;
  try {
    for (const v of [undefined, "true"]) {
      if (v === undefined) delete process.env.COLONY_AUTOPOST; else process.env.COLONY_AUTOPOST = v;
      const r = await p._shareLearning("toku", { id: "abc12345", type: "x" }, { capability: "c", output: "o", meta: { qa: 90 } });
      assert.strictEqual(r.shared, false); assert.strictEqual(r.private, true);
    }
    assert.strictEqual(calls.length, 0);
    assert.ok(limits.tasksSince(60000).toku.n >= 1, "the task is still logged privately for the owner report");
  } finally { if (saved === undefined) delete process.env.COLONY_AUTOPOST; else process.env.COLONY_AUTOPOST = saved; }
});
