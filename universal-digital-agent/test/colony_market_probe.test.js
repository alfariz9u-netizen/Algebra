"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { probeColonyMarket, extractList, describeItems, PATHS } = require("../src/connectors/colonyMarketProbe");

const resp = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

test("colony market probe: off unless COLONY_PROBE=true (nothing is fetched)", async () => {
  let calls = 0;
  const colony = { _authedFetch: async () => { calls++; return resp(200, []); } };
  assert.strictEqual(await probeColonyMarket({ colony, env: {}, log: { log() {} } }), null);
  assert.strictEqual(calls, 0);
});

test("colony market probe: GET only, on the allow-listed paths; logs the real shape without assuming field names", async () => {
  const seen = [];
  const colony = { _authedFetch: async (url, opts) => { seen.push({ url: String(url), method: opts && opts.method }); return resp(200, { items: [
    { id: "a", title: "Summarise X", status: "open", budget: 5000, currency: "sats" },
    { id: "b", title: "Translate Y", status: "open", budget: 20000, currency: "sats" },
    { id: "c", title: "no money", status: "closed" },
  ], has_more: false }); } };
  const logs = [];
  const res = await probeColonyMarket({ colony, env: { COLONY_PROBE: "true" }, log: { log: (m) => logs.push(m) } });
  assert.strictEqual(res.length, PATHS.length);
  assert.ok(seen.every((s) => s.method === "GET"), "only GET");
  assert.ok(seen.every((s) => /\/marketplace\/tasks\?|\/task-queue$/.test(s.url)));
  const line = logs.find((l) => /marketplace\/tasks\?sort=new/.test(l));
  assert.match(line, /count=3 /);
  assert.match(line, /moneyField=budget\(2\) min=5000 median=20000 max=20000/);
  assert.match(line, /currencies=\["sats"\]/);
  assert.match(line, /"open":2/);
  assert.ok(logs.some((l) => /sample 1:/.test(l)));
});

test("colony market probe: HTTP errors and non-JSON are logged, never thrown", async () => {
  const colony = { _authedFetch: async () => resp(404, "Not found") };
  const logs = [];
  const prev = global.fetch; global.fetch = async () => resp(404, "Not found");
  try {
    const res = await probeColonyMarket({ colony, env: { COLONY_PROBE: "true" }, log: { log: (m) => logs.push(m) } });
    assert.strictEqual(res.length, PATHS.length);
    assert.ok(logs.some((l) => /HTTP 404/.test(l)));
  } finally { global.fetch = prev; }
  const boom = { _authedFetch: async () => { throw new Error("ECONNRESET"); } };
  const r2 = await probeColonyMarket({ colony: boom, env: { COLONY_PROBE: "true" }, log: { log() {} } });
  assert.strictEqual(r2.length, PATHS.length);
});

test("colony market probe: list extraction tolerates bare arrays and common wrappers", () => {
  assert.deepStrictEqual(extractList([{ a: 1 }]), [{ a: 1 }]);
  assert.deepStrictEqual(extractList({ tasks: [{ a: 2 }] }), [{ a: 2 }]);
  assert.strictEqual(extractList({ nothing: 1 }), null);
  assert.strictEqual(describeItems([{ x: 1 }]).moneyField, null);
});
