"use strict";

/**
 * Off-site backup of the agent's Supabase state.
 *
 * WHY: the agent's memory (circuit-breaker state, dedupe fingerprints, reputation, lessons, the economic ledger)
 * lives only in one Supabase project. A free-plan project is paused after a week without activity and has no
 * automatic backups, so a pause, a deletion or an account problem would lose everything the agent has learned.
 * The backup is a gzipped JSON file that the Telegram bot sends to the allow-listed chat: the copy then lives in the
 * owner's own chat history, with no extra service, key or cost.
 *
 * SCOPES
 *   core: learning_state + moltbook_state + economic_events   (small, daily)
 *   full: core + learnings WITHOUT the `embedding` vector column  (weekly; the vectors are ~80% of that table's size
 *         and are derived data, so they are left out; restored rows get a NULL embedding)
 *
 * The file carries no environment variables or API keys: only the rows of those tables.
 */

const zlib = require("node:zlib");

const FORMAT_VERSION = 1;
const META_KEY = "backupMeta";

// Columns of `learnings` except the (large, derived) embedding.
const LEARNINGS_COLUMNS = "id,content,task_type,connector,outcome,importance,metadata,times_used,created_at,last_used_at,embedding_source";

const TABLES = {
  learning_state: { query: "select=*&order=key.asc", onConflict: "key", mode: "merge", scope: "core" },
  moltbook_state: { query: "select=*&order=key.asc", onConflict: "key", mode: "merge", scope: "core" },
  economic_events: { query: "select=*&order=timestamp.asc,id.asc", onConflict: "id", mode: "ignore", scope: "core" },
  learnings: { query: `select=${LEARNINGS_COLUMNS}&order=created_at.asc,id.asc`, onConflict: "id", mode: "merge", scope: "full" },
};

function tablesForScope(scope) {
  return Object.keys(TABLES).filter((t) => scope === "full" || TABLES[t].scope === "core");
}

/** Read the tables of `scope` and return { buffer (gzip), filename, counts, bytes }. */
async function createBackup({ remote, scope = "core", now = new Date() } = {}) {
  if (!remote || !remote.enabled) throw new Error("Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_KEY): nothing to back up.");
  if (scope !== "core" && scope !== "full") throw new Error(`unknown backup scope "${scope}" (use core or full)`);
  const tables = {};
  const counts = {};
  for (const name of tablesForScope(scope)) {
    const rows = await remote.selectAll(name, TABLES[name].query);
    // The marker of the previous backup is bookkeeping, not agent state.
    tables[name] = name === "learning_state" ? rows.filter((r) => r.key !== META_KEY) : rows;
    counts[name] = tables[name].length;
  }
  const payload = { format: FORMAT_VERSION, scope, createdAt: now.toISOString(), counts, tables };
  const buffer = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 9 });
  const stamp = now.toISOString().replace(/[:T]/g, "-").slice(0, 16);
  return { buffer, filename: `agent-backup-${scope}-${stamp}.json.gz`, counts, bytes: buffer.length };
}

/** Parse + validate a backup file (gzip or plain JSON). Throws on anything unexpected. */
function parseBackup(input) {
  let buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  const data = JSON.parse(buf.toString("utf8"));
  if (!data || data.format !== FORMAT_VERSION || typeof data.tables !== "object" || data.tables === null) {
    throw new Error("not a recognised agent backup file (format/version mismatch)");
  }
  for (const name of Object.keys(data.tables)) {
    if (!TABLES[name]) throw new Error(`backup contains an unexpected table "${name}"`);
    if (!Array.isArray(data.tables[name])) throw new Error(`table "${name}" is not a list of rows`);
  }
  return data;
}

/**
 * Write a backup back into Supabase. economic_events are inserted only if missing (never overwritten);
 * the other tables are upserted. Returns the number of rows sent per table.
 */
async function restoreBackup({ remote, input, batchSize = 500 } = {}) {
  if (!remote || !remote.enabled) throw new Error("Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_KEY).");
  const data = parseBackup(input);
  const sent = {};
  for (const name of Object.keys(data.tables)) {
    const rows = data.tables[name];
    const { onConflict, mode } = TABLES[name];
    for (let i = 0; i < rows.length; i += batchSize) {
      await remote.upsert(name, rows.slice(i, i + batchSize), { onConflict, mode });
    }
    sent[name] = rows.length;
  }
  return sent;
}

// ---- schedule bookkeeping (one row in learning_state, ignored by the learning engine) ----

async function readMeta(remote) {
  try {
    const rows = await remote.request("GET", `learning_state?key=eq.${META_KEY}&select=value`);
    return (Array.isArray(rows) && rows[0] && rows[0].value) || {};
  } catch {
    return {};
  }
}

async function writeMeta(remote, meta) {
  await remote.upsert("learning_state", [{ key: META_KEY, value: meta, updated_at: new Date().toISOString() }], { onConflict: "key", mode: "merge" });
}

/**
 * Decide which backup (if any) is due: "full" weekly, otherwise "core" daily. Pure function so it can be tested.
 * `meta` is { lastCore: ms, lastFull: ms } (a full backup also counts as a core one).
 */
function dueScope(meta, now = Date.now(), { coreEveryMs = 24 * 3600e3, fullEveryMs = 7 * 24 * 3600e3 } = {}) {
  const lastFull = Number(meta?.lastFull) || 0;
  const lastCore = Math.max(Number(meta?.lastCore) || 0, lastFull);
  if (now - lastFull >= fullEveryMs) return "full";
  if (now - lastCore >= coreEveryMs) return "core";
  return null;
}

module.exports = { createBackup, parseBackup, restoreBackup, readMeta, writeMeta, dueScope, tablesForScope, TABLES, META_KEY, FORMAT_VERSION };
