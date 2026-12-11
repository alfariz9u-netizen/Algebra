"use strict";
const { test, mock } = require("node:test");
const assert = require("node:assert");

// Production 2026-12-11: 14,637 of 15,762 economic_events rows (93%) were task_discovered, written again every cycle for
// the same ~20 agentMarket / toku / moltJobs listings; and nothing ever called prune(), so the table only grew.

test("a listing is written to the ledger as task_discovered once per connector, not once per cycle", () => {
  const MarketplacePipeline = require("../src/core/marketplacePipeline");
  const p = Object.create(MarketplacePipeline.prototype);
  p._discoveredSeen = {};
  assert.strictEqual(p._firstTimeSeen("agentMarket", "t1"), true);
  assert.strictEqual(p._firstTimeSeen("agentMarket", "t1"), false, "same listing, next cycle: not written again");
  assert.strictEqual(p._firstTimeSeen("agentMarket", 1), true);
  assert.strictEqual(p._firstTimeSeen("agentMarket", "1"), false, "numeric and string ids are the same listing");
  assert.strictEqual(p._firstTimeSeen("tokuAgency", "t1"), true, "ids are tracked per connector");
  assert.strictEqual(p._firstTimeSeen("github", undefined), true, "a listing without an id is always counted (nothing to compare)");
  assert.strictEqual(p._firstTimeSeen("github", ""), true);
});

test("the seen-set is bounded: an id evicted long ago is simply counted once more", () => {
  const MarketplacePipeline = require("../src/core/marketplacePipeline");
  const p = Object.create(MarketplacePipeline.prototype);
  p._discoveredSeen = {};
  for (let i = 0; i < 5100; i++) p._firstTimeSeen("c", `id-${i}`);
  assert.ok(p._discoveredSeen.c.size <= 5000);
  assert.strictEqual(p._firstTimeSeen("c", "id-5099"), false, "recent ids are remembered");
  assert.strictEqual(p._firstTimeSeen("c", "id-0"), true, "the oldest was evicted");
});

test("the pipeline source only writes task_discovered through _firstTimeSeen (guards against the per-cycle write coming back)", () => {
  const src = require("node:fs").readFileSync(require.resolve("../src/core/marketplacePipeline.js"), "utf8");
  const writes = src.split("\n").filter((l) => l.includes('type: "task_discovered"'));
  assert.strictEqual(writes.length, 1);
  assert.match(writes[0], /_firstTimeSeen\(/);
});

test("daily maintenance prunes the ledger and learning state after 30 min, then every 24 h, and survives a failure", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    const { startMaintenanceScheduler } = require("../src/combinedServer");
    const calls = [];
    let fail = false;
    const agent = {
      economics: { prune: (o) => { if (fail) throw new Error("boom"); calls.push(["economics", o]); return { before: 20000, after: 100, removed: 19900 }; } },
      learning: { prune: (o) => { calls.push(["learning", o]); return { removed: 2 }; } },
    };
    delete process.env.ECONOMICS_MAX_ENTRIES; delete process.env.ECONOMICS_MAX_AGE_MS; delete process.env.MAINTENANCE_ENABLED;
    const stop = startMaintenanceScheduler(agent);
    mock.timers.tick(29 * 60 * 1000);
    assert.strictEqual(calls.length, 0, "not at startup: a redeploy must not trigger it");
    mock.timers.tick(2 * 60 * 1000);
    assert.deepStrictEqual(calls[0], ["economics", { maxAgeMs: 120 * 24 * 3600 * 1000, maxEntries: 30000 }]);
    assert.strictEqual(calls[1][0], "learning");
    fail = true;
    assert.doesNotThrow(() => mock.timers.tick(24 * 3600 * 1000), "a failing prune is logged, never thrown into the event loop");
    fail = false;
    mock.timers.tick(24 * 3600 * 1000);
    assert.ok(calls.filter((c) => c[0] === "economics").length >= 2, "it runs again the next day");
    stop();
    const before = calls.length;
    mock.timers.tick(48 * 3600 * 1000);
    assert.strictEqual(calls.length, before, "stopped schedulers do not run");
  } finally {
    mock.timers.reset();
  }
});

test("maintenance honours env overrides and can be disabled", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    const { startMaintenanceScheduler } = require("../src/combinedServer");
    const seen = [];
    const agent = { economics: { prune: (o) => { seen.push(o); return { before: 1, after: 1, removed: 0 }; } }, learning: { prune: () => ({ removed: 0 }) } };
    process.env.ECONOMICS_MAX_ENTRIES = "500";
    process.env.ECONOMICS_MAX_AGE_MS = "86400000";
    const stop = startMaintenanceScheduler(agent);
    mock.timers.tick(31 * 60 * 1000);
    assert.deepStrictEqual(seen[0], { maxAgeMs: 86400000, maxEntries: 500 });
    stop();
    process.env.MAINTENANCE_ENABLED = "false";
    const off = startMaintenanceScheduler(agent);
    mock.timers.tick(48 * 3600 * 1000);
    assert.strictEqual(seen.length, 1, "MAINTENANCE_ENABLED=false schedules nothing");
    off();
  } finally {
    delete process.env.ECONOMICS_MAX_ENTRIES; delete process.env.ECONOMICS_MAX_AGE_MS; delete process.env.MAINTENANCE_ENABLED;
    mock.timers.reset();
  }
});
