"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const backup = require("../src/services/backup");
const TelegramApprovalBot = require("../src/telegramApprovalBot");

/** In-memory stand-in for SupabaseState: tables are arrays; records every upsert. */
function fakeRemote(initial) {
  const tables = JSON.parse(JSON.stringify(initial));
  const upserts = [];
  return {
    enabled: true,
    tables,
    upserts,
    async selectAll(name, query) { upserts.push({ read: name, query }); return (tables[name] || []).slice(); },
    async request(method, pathAndQuery) {
      const m = pathAndQuery.match(/^learning_state\?key=eq\.([^&]+)/);
      if (method === "GET" && m) return (tables.learning_state || []).filter((r) => r.key === m[1]).map((r) => ({ value: r.value }));
      throw new Error(`unexpected request ${method} ${pathAndQuery}`);
    },
    async upsert(name, rows, opts) {
      upserts.push({ table: name, rows, opts });
      tables[name] = tables[name] || [];
      for (const row of rows) {
        const k = opts.onConflict;
        const i = tables[name].findIndex((r) => r[k] === row[k]);
        if (i >= 0) { if (opts.mode !== "ignore") tables[name][i] = row; } else tables[name].push(row);
      }
    },
  };
}

const DATA = {
  learning_state: [{ key: "circuits", value: { a: 1 }, updated_at: "2026-12-11T00:00:00Z" }, { key: "backupMeta", value: { lastCore: 5 }, updated_at: "x" }],
  moltbook_state: [{ key: "post_state", value: { n: 1 }, updated_at: "y" }],
  economic_events: [{ id: "e1", timestamp: 1, type: "task_completed" }, { id: "e2", timestamp: 2, type: "task_failed" }],
  learnings: [{ id: "l1", content: "lesson", importance: 3 }],
};

test("core backup holds the three small tables, skips learnings and the backup marker row", async () => {
  const remote = fakeRemote(DATA);
  const made = await backup.createBackup({ remote, scope: "core", now: new Date("2026-12-11T01:30:00Z") });
  assert.deepStrictEqual(made.counts, { learning_state: 1, moltbook_state: 1, economic_events: 2 });
  assert.match(made.filename, /^agent-backup-core-2026-12-11-01-30\.json\.gz$/);
  const parsed = backup.parseBackup(made.buffer);
  assert.strictEqual(parsed.tables.learning_state[0].key, "circuits");
  assert.ok(!("learnings" in parsed.tables));
});

test("full backup adds learnings and asks for them WITHOUT the embedding column", async () => {
  const remote = fakeRemote(DATA);
  const made = await backup.createBackup({ remote, scope: "full" });
  assert.strictEqual(made.counts.learnings, 1);
  const read = remote.upserts.find((u) => u.read === "learnings");
  assert.ok(!/embedding[,&]|embedding$/.test(read.query.replace("embedding_source", "")), "embedding vector must not be selected");
  assert.match(read.query, /embedding_source/);
});

test("restore round-trips into an empty project, and never overwrites existing economic events", async () => {
  const src = fakeRemote(DATA);
  const made = await backup.createBackup({ remote: src, scope: "full" });
  const dst = fakeRemote({ economic_events: [{ id: "e1", timestamp: 1, type: "ALREADY_THERE" }] });
  const sent = await backup.restoreBackup({ remote: dst, input: made.buffer });
  assert.deepStrictEqual(sent, { learning_state: 1, moltbook_state: 1, economic_events: 2, learnings: 1 });
  assert.strictEqual(dst.tables.economic_events.find((r) => r.id === "e1").type, "ALREADY_THERE");
  assert.strictEqual(dst.tables.economic_events.length, 2);
  assert.strictEqual(dst.tables.learnings[0].content, "lesson");
});

test("restore batches large tables", async () => {
  const rows = Array.from({ length: 1201 }, (_, i) => ({ id: `e${i}`, timestamp: i }));
  const made = await backup.createBackup({ remote: fakeRemote({ economic_events: rows }), scope: "core" });
  const dst = fakeRemote({});
  await backup.restoreBackup({ remote: dst, input: made.buffer, batchSize: 500 });
  assert.deepStrictEqual(dst.upserts.filter((u) => u.table === "economic_events").map((u) => u.rows.length), [500, 500, 201]);
});

test("parseBackup rejects foreign or tampered files", () => {
  assert.throws(() => backup.parseBackup(Buffer.from("{}")), /not a recognised/);
  const bad = zlib.gzipSync(Buffer.from(JSON.stringify({ format: 1, tables: { users: [] } })));
  assert.throws(() => backup.parseBackup(bad), /unexpected table/);
  assert.throws(() => backup.parseBackup(zlib.gzipSync(Buffer.from(JSON.stringify({ format: 1, tables: { learnings: "x" } })))), /not a list/);
});

test("createBackup refuses without Supabase configured", async () => {
  await assert.rejects(() => backup.createBackup({ remote: { enabled: false } }), /not configured/);
  await assert.rejects(() => backup.createBackup({ remote: fakeRemote({}), scope: "nope" }), /unknown backup scope/);
});

test("schedule: first run is a full backup, then daily core, weekly full", () => {
  const H = 3600e3, D = 24 * H, now = 100 * D;
  assert.strictEqual(backup.dueScope({}, now), "full");
  assert.strictEqual(backup.dueScope({ lastFull: now - 2 * D, lastCore: now - 2 * D }, now), "core");
  assert.strictEqual(backup.dueScope({ lastFull: now - 2 * D, lastCore: now - 3 * H }, now), null);
  assert.strictEqual(backup.dueScope({ lastFull: now - 8 * D, lastCore: now - 1 * H }, now), "full");
  assert.strictEqual(backup.dueScope({ lastFull: now - 1 * H }, now), null, "a full backup also counts as a core one");
});

test("bot: /backup sends the file to the allowed chat, records the time only after delivery, and a failed send is not recorded", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-"));
  const sentDocs = [];
  const messages = [];
  let failUpload = false;
  const fakeFetch = async (url, opts) => {
    const method = url.split("/").pop();
    if (method === "sendDocument") {
      if (failUpload) return { json: async () => ({ ok: false, description: "Request Entity Too Large" }) };
      const file = opts.body.get("document");
      sentDocs.push({ chat: opts.body.get("chat_id"), name: file.name, caption: opts.body.get("caption"), buf: Buffer.from(await file.arrayBuffer()) });
      return { json: async () => ({ ok: true, result: {} }) };
    }
    const params = JSON.parse(opts.body);
    if (method === "sendMessage") messages.push(params.text);
    return { json: async () => ({ ok: true, result: method === "getUpdates" ? [] : {} }) };
  };
  const remote = fakeRemote(DATA);
  const bot = new TelegramApprovalBot({ botToken: "t", persistDir: dataDir, allowedChatIds: "111", fetchImpl: fakeFetch, backupRemote: remote });

  await bot.handleUpdate({ update_id: 1, message: { chat: { id: 111, type: "private" }, from: { id: 111 }, text: "/backup core" } });
  assert.strictEqual(sentDocs.length, 1);
  assert.strictEqual(sentDocs[0].chat, "111");
  assert.match(sentDocs[0].name, /^agent-backup-core-.*\.json\.gz$/);
  assert.match(sentDocs[0].caption, /economic_events: 2/);
  assert.strictEqual(backup.parseBackup(sentDocs[0].buf).tables.economic_events.length, 2);
  assert.ok(messages.some((m) => /✅ core backup sent/.test(m)));
  const meta = await backup.readMeta(remote);
  assert.ok(meta.lastCore > 0 && !meta.lastFull);

  // upload fails -> reported, and the schedule marker does not move
  failUpload = true;
  const before = (await backup.readMeta(remote)).lastCore;
  await new Promise((r) => setTimeout(r, 5));
  await bot.handleUpdate({ update_id: 2, message: { chat: { id: 111, type: "private" }, from: { id: 111 }, text: "/backup full" } });
  assert.ok(messages.some((m) => /❌ Backup failed/.test(m)));
  assert.strictEqual((await backup.readMeta(remote)).lastCore, before);
  assert.ok(!(await backup.readMeta(remote)).lastFull);

  // unauthorized chat gets nothing
  failUpload = false;
  const n = sentDocs.length;
  await bot.handleUpdate({ update_id: 3, message: { chat: { id: 999, type: "private" }, from: { id: 999 }, text: "/backup" } });
  assert.strictEqual(sentDocs.length, n);
  // bad argument
  await bot.handleUpdate({ update_id: 4, message: { chat: { id: 111, type: "private" }, from: { id: 111 }, text: "/backup everything" } });
  assert.ok(messages.some((m) => /Usage: \/backup/.test(m)));
});

test("restore CLI --check validates a file without touching anything", async () => {
  const made = await backup.createBackup({ remote: fakeRemote(DATA), scope: "core" });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bk-")), "b.json.gz");
  fs.writeFileSync(file, made.buffer);
  const { main } = require("../src/restoreBackupCli");
  const logs = [];
  const orig = console.log; console.log = (...a) => logs.push(a.join(" "));
  try { assert.strictEqual(await main([file, "--check"]), 0); } finally { console.log = orig; }
  assert.ok(logs.some((l) => /economic_events: 2 rows/.test(l)));
  assert.ok(logs.some((l) => /nothing was written/.test(l)));
});
