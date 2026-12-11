#!/usr/bin/env node
"use strict";

/**
 * Restore a backup file (made by the Telegram /backup command or the automatic schedule) into Supabase.
 *
 *   SUPABASE_URL=https://<project>.supabase.co SUPABASE_SERVICE_KEY=<service key> \
 *     node src/restoreBackupCli.js agent-backup-full-2026-12-11-04-30.json.gz [--check]
 *
 * --check only reads and validates the file and prints what it contains; nothing is written.
 * The target project must already have the tables (see src/db/schema.sql and the Supabase migrations).
 * economic_events are only inserted when missing; the other tables are upserted. `learnings` rows come back
 * without their embedding vector (it is not part of the backup).
 */

const fs = require("node:fs");
const { SupabaseState } = require("./core/persistence/supabaseState");
const { parseBackup, restoreBackup } = require("./services/backup");

async function main(argv) {
  const file = argv.find((a) => !a.startsWith("--"));
  const checkOnly = argv.includes("--check");
  if (!file) {
    console.error("usage: node src/restoreBackupCli.js <backup-file> [--check]");
    return 2;
  }
  const raw = fs.readFileSync(file);
  const data = parseBackup(raw);
  console.log(`Backup "${data.scope}" created ${data.createdAt}:`);
  for (const [table, rows] of Object.entries(data.tables)) console.log(`  ${table}: ${rows.length} rows`);
  if (checkOnly) {
    console.log("--check given: nothing was written.");
    return 0;
  }
  const remote = new SupabaseState();
  if (!remote.enabled) {
    console.error("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set to restore.");
    return 2;
  }
  const sent = await restoreBackup({ remote, input: raw });
  console.log("Restored:", JSON.stringify(sent));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error("restore failed:", err.message);
    process.exit(1);
  });
}

module.exports = { main };
