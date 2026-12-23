"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { startStallWatchdog } = require("../src/core/stallWatchdog");

const H = 3600 * 1000;
function setup({ env = {} } = {}) {
  let t = 1_000_000_000_000;
  const sent = [];
  const agent = { economics: { events: [] } };
  const stop = startStallWatchdog({ agent, notify: async (m) => sent.push(m), env, intervalMs: 1e9, now: () => t });
  return { agent, stop, sent, tick: (ms) => (t += ms), at: () => t };
}

test("no alert before the threshold, alert after it with the top failure reason (key scrubbed)", async () => {
  const s = setup();
  s.tick(1 * H);
  assert.strictEqual((await s.stop.check()).status, "ok");
  for (let i = 0; i < 3; i++) s.agent.economics.events.push({ type: "task_failed", timestamp: s.at(), reason: "GroqClient: Invalid API Key gsk_abcdefghijklmnop123" });
  s.agent.economics.events.push({ type: "task_failed", timestamp: s.at(), reason: "other" });
  s.tick(1.5 * H);
  assert.strictEqual((await s.stop.check()).status, "alerted");
  assert.match(s.sent[0], /2\.5 ساعة/);
  assert.match(s.sent[0], /Invalid API Key/);
  assert.ok(!/gsk_abcdefghijklmnop123/.test(s.sent[0]), "key-shaped text is scrubbed");
  s.stop();
});

test("repeats only after 6 hours, then announces recovery once", async () => {
  const s = setup();
  s.tick(3 * H);
  await s.stop.check(); s.tick(1 * H);
  assert.strictEqual((await s.stop.check()).status, "already_alerted");
  s.agent.economics.events.push({ type: "task_completed", timestamp: s.at() });
  assert.strictEqual((await s.stop.check()).status, "recovered");
  assert.strictEqual((await s.stop.check()).status, "ok");
  assert.strictEqual(s.sent.length, 2);
  s.stop();
});

test("STALL_ALERT=off disables it", () => {
  const s = setup({ env: { STALL_ALERT: "off" } });
  assert.strictEqual(typeof s.stop.check, "undefined");
});
