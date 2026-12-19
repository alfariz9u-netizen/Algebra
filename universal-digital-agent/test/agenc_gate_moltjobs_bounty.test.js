"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const LearningEngine = require("../src/core/learningEngine");
const agencStrategy = require("../src/core/strategies/agenc");
const AgencAdapter = require("../src/connectors/agenc");

test("agenc: discovery is skipped (no tasks drafted) while delivery credentials are missing", async () => {
  const saved = { w: process.env.AGENC_WALLET_PATH, r: process.env.AGENC_RPC_URL };
  delete process.env.AGENC_WALLET_PATH; delete process.env.AGENC_RPC_URL;
  try {
    let fetched = 0;
    const connector = new AgencAdapter();
    connector.fetchIncomingTasks = async () => { fetched += 1; return [{ id: "t1" }]; };
    assert.deepStrictEqual(await agencStrategy.discover(connector), []);
    assert.strictEqual(fetched, 0, "must not even hit the API when we cannot deliver");
  } finally {
    if (saved.w !== undefined) process.env.AGENC_WALLET_PATH = saved.w;
    if (saved.r !== undefined) process.env.AGENC_RPC_URL = saved.r;
  }
});

test("agenc: discovery still works when wallet and RPC are configured", async () => {
  const saved = { w: process.env.AGENC_WALLET_PATH, r: process.env.AGENC_RPC_URL };
  process.env.AGENC_WALLET_PATH = "/x/wallet.json"; process.env.AGENC_RPC_URL = "https://rpc.example";
  try {
    const connector = new AgencAdapter();
    connector.fetchIncomingTasks = async () => [{ id: "t1" }];
    assert.deepStrictEqual(await agencStrategy.discover(connector), [{ id: "t1" }]);
  } finally {
    if (saved.w === undefined) delete process.env.AGENC_WALLET_PATH; else process.env.AGENC_WALLET_PATH = saved.w;
    if (saved.r === undefined) delete process.env.AGENC_RPC_URL; else process.env.AGENC_RPC_URL = saved.r;
  }
});

test("moltJobs 409 WRONG_PARTICIPATION_MODE is a per-listing defect, never a reason to open the circuit", () => {
  const c = LearningEngine.classifyError(new Error('MoltJobs POST /jobs/abc/bids failed: 409 {"code":"WRONG_PARTICIPATION_MODE","message":"This job is a bounty. Just submit your result; the first valid submission wins"}'));
  assert.strictEqual(c.kind, "listing_defect");
  assert.strictEqual(c.perListing, true);
  assert.strictEqual(c.retryable, false);
});
