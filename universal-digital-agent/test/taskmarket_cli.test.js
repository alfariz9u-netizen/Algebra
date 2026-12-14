"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const { runCli, probeTaskmarket, parseTaskList, summarizeTasks, sandboxEnv, READ_ONLY_COMMANDS } = require("../src/connectors/taskmarketCli");

function fakeSpawn({ out = "", err = "", code = 0, hang = false } = {}) {
  const calls = [];
  const impl = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const c = new EventEmitter();
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.kill = () => { c.killed = true; };
    if (!hang) setImmediate(() => { if (out) c.stdout.emit("data", out); if (err) c.stderr.emit("data", err); c.emit("close", code); });
    return c;
  };
  impl.calls = calls;
  return impl;
}

test("taskmarket: third-party CLI runs with a minimal env — none of this process' secrets", async () => {
  process.env.SUPABASE_SERVICE_KEY = "secret-1"; process.env.CDP_API_KEY_SECRET = "secret-2"; process.env.MOLTBOOK_API_KEY = "secret-3";
  try {
    const sp = fakeSpawn({ out: "ok" });
    const r = await runCli(["init", "--help"], { bin: "/x/taskmarket", home: "/tmp/tm-home-test", spawnImpl: sp });
    assert.strictEqual(r.code, 0);
    const env = sp.calls[0].opts.env;
    assert.deepStrictEqual(Object.keys(env).sort(), ["CI", "HOME", "NODE_ENV", "PATH", "USERPROFILE", "XDG_CONFIG_HOME"]);
    assert.ok(!JSON.stringify(env).includes("secret-"), "no secret leaks into the child env");
    assert.strictEqual(sp.calls[0].opts.shell, false);
  } finally { delete process.env.SUPABASE_SERVICE_KEY; delete process.env.CDP_API_KEY_SECRET; delete process.env.MOLTBOOK_API_KEY; }
});

test("taskmarket: only allow-listed read-only commands can run (no init / withdraw / submit / claim / legal accept)", async () => {
  const sp = fakeSpawn();
  for (const bad of [["init"], ["wallet", "withdraw", "--to", "0x1", "--amount", "1"], ["task", "submit", "1", "--file", "x"], ["task", "claim", "1"], ["legal", "accept"], ["whoami", "; rm -rf /"], ["--network", "base", "init"], ["wallet", "import"]]) {
    const r = await runCli(bad, { bin: "/x/taskmarket", home: "/tmp/tm-home-test", spawnImpl: sp });
    assert.match(r.stderr, /refused/);
  }
  assert.strictEqual(sp.calls.length, 0, "nothing was spawned");
  // every command that names a write-capable subcommand must be help-only
  for (const a of READ_ONLY_COMMANDS) {
    const writey = a.some((x) => ["init", "import", "withdraw", "claim", "submit", "accept", "create"].includes(x));
    if (writey) assert.strictEqual(a[a.length - 1], "--help", `${a.join(" ")} must be help-only`);
  }
});

test("taskmarket: missing CLI, timeout and process errors are reported, never thrown", async () => {
  assert.match((await runCli(["init", "--help"], { bin: null })).stderr, /not installed/);
  const hung = await runCli(["init", "--help"], { bin: "/x/taskmarket", home: "/tmp/tm-home-test", spawnImpl: fakeSpawn({ hang: true }), timeoutMs: 20 });
  assert.strictEqual(hung.timedOut, true);
  const boom = await runCli(["init", "--help"], { bin: "/x/taskmarket", home: "/tmp/tm-home-test", spawnImpl: () => { throw new Error("EACCES"); } });
  assert.match(boom.stderr, /spawn failed: EACCES/);
});

test("taskmarket: parseTaskList accepts a bare array or an object holding one, and says null for non-JSON", () => {
  assert.deepStrictEqual(parseTaskList('[{"id":"1"}]'), [{ id: "1" }]);
  assert.deepStrictEqual(parseTaskList('{"tasks":[{"id":"2"}]}'), [{ id: "2" }]);
  assert.deepStrictEqual(parseTaskList('{"ok":true,"data":{"tasks":[{"id":"3"}],"next":null}}'), [{ id: "3" }]); // real shape seen in production
  assert.strictEqual(parseTaskList("No open tasks."), null);
  assert.strictEqual(parseTaskList('{"x":1}'), null);
});

test("taskmarket probe: off by default; when on, logs each command's real output once", async () => {
  assert.strictEqual(await probeTaskmarket({ env: {}, log: { log() {} } }), null);
  // installed CLI is simulated by pointing findBin at a real file via the run stub (probe asks findBin itself)
  const fs = require("node:fs"); const path = require("node:path");
  const binDir = path.join(process.cwd(), "node_modules", ".bin"); const bin = path.join(binDir, "taskmarket");
  const existed = fs.existsSync(bin);
  if (!existed) { fs.mkdirSync(binDir, { recursive: true }); fs.writeFileSync(bin, "#!/bin/sh\n"); }
  try {
    const logs = [];
    const run = async (args) => ({ code: 0, stdout: args.includes("list") && args.includes("--status") ? '{"ok":true,"data":{"tasks":[{"id":"a","mode":"bounty","reward":"5000000"},{"id":"b","mode":"claim","reward":"1000000"}]}}' : "usage: taskmarket ...", stderr: "", timedOut: false });
    const res = await probeTaskmarket({ env: { TASKMARKET_PROBE: "true" }, log: { log: (m) => logs.push(m) }, run });
    assert.strictEqual(res.length, READ_ONLY_COMMANDS.length);
    assert.ok(logs.some((l) => /open tasks on base: count=2 byMode=\{"bounty":1,"claim":1\} .*totalUsd=6 /.test(l)), logs.join("\n"));
    assert.ok(logs.some((l) => /top-rewards 1-5:/.test(l)));
    assert.ok(logs.some((l) => /wallet import --help` -> exit=0/.test(l)));
  } finally { if (!existed) { fs.rmSync(bin, { force: true }); try { fs.rmdirSync(binDir); fs.rmdirSync(path.join(process.cwd(), "node_modules")); } catch { /* not empty */ } } }
});

test("taskmarket: sandboxEnv keeps only PATH + its own HOME", () => {
  const e = sandboxEnv("/h", { PATH: "/bin", SECRET: "x" });
  assert.deepStrictEqual(e, { PATH: "/bin", HOME: "/h", USERPROFILE: "/h", XDG_CONFIG_HOME: "/h/.config", NODE_ENV: "production", CI: "1" });
});

test("taskmarket: summarizeTasks reads reward in 6-decimal USDC units and counts modes/stake", () => {
  const now = Date.parse("2026-12-14T00:00:00Z");
  const s = summarizeTasks([
    { referenceCode: "TSK-A", mode: "bounty", reward: "5000000", expiryTime: "2026-12-20T00:00:00Z", description: "Write a   script", stakeRequired: false },
    { referenceCode: "TSK-B", mode: "claim", reward: "250000", expiryTime: "2026-12-15T00:00:00Z", description: "x", stakeRequired: true, hasAccessPassword: true },
  ], now);
  assert.strictEqual(s.count, 2);
  assert.deepStrictEqual(s.byMode, { bounty: 1, claim: 1 });
  assert.strictEqual(s.totalUsd, 5.25);
  assert.strictEqual(s.maxUsd, 5);
  assert.strictEqual(s.staked, 1);
  assert.strictEqual(s.passworded, 1);
  assert.strictEqual(s.rows[0].days, 6);
  assert.strictEqual(s.rows[0].text, "Write a script");
});
