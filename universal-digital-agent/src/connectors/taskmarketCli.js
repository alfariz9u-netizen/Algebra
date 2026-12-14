"use strict";

/**
 * Taskmarket (Daydreams) — STAGE 1b: read-only diagnostic probe. No money, no wallet creation, no submissions.
 *
 * WHAT IS VERIFIED (from the vendor's own skill file + two independent write-ups, 2026-12):
 *   - First-party CLI on npm: `@lucid-agents/taskmarket` (binary `taskmarket`). Chain: Base (USDC), escrow on-chain.
 *   - Documented commands used here: `task list --status open`, `whoami`, `legal status`, `--help`.
 *   - The CLI has NO default network and requires the legal bundle to be accepted before any write.
 * WHAT IS NOT KNOWN (so nothing below parses or depends on it): the CLI's output format, the flag that selects the
 *   network, the REST/OpenAPI spec (the vendor points to `/openapi.json` + `raw-api.md`, neither could be read).
 * Therefore this stage only RUNS the read-only commands and LOGS their real output once; stage 2 (discover + submit)
 * is written from that evidence instead of from guesses.
 *
 * SAFETY:
 *   - Third-party code runs with a MINIMAL environment (PATH + its own HOME). It never sees SUPABASE_*, CDP_*,
 *     MOLTBOOK_*, wallet or API keys from this process.
 *   - Off unless TASKMARKET_PROBE=true. Never runs `init` (creates a wallet), `wallet withdraw`, `task submit`,
 *     `task claim` or `legal accept`: those are deliberately absent from the allow-list below.
 *   - Hard timeout and output cap per command; everything is non-fatal.
 *
 * Env: TASKMARKET_PROBE=true   TASKMARKET_HOME (default <PERSIST_DIR|./data>/taskmarket-home)
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const MAX_OUTPUT = 1_500_000; // the open-task list is big JSON; truncating it would make it unparseable
const DEFAULT_TIMEOUT_MS = 60 * 1000;

/**
 * The ONLY command lines this module will run. Stage 1b: everything is either `--help` (prints usage, changes nothing)
 * or a plain read (`task list`, `capabilities`). Evidence from the first probe (2026-12-13 23:56 UTC): the CLI needs
 * `--network <name>` (or TASKMARKET_NETWORK); its keystore lives at $HOME/.taskmarket/keystore.json; `wallet import`
 * exists for an existing private key; errors come back as JSON `{"ok":false,"error":...}` on stderr.
 */
const READ_ONLY_COMMANDS = [
  ["--network", "base", "task", "list", "--status", "open"],
  ["--network", "base", "capabilities", "list"],
  ["task", "list", "--help"],
  ["task", "claim-code", "--help"],
  ["wallet", "balance", "--help"],
  ["init", "--help"],
  ["wallet", "import", "--help"],
  ["task", "submit", "--help"],
];
const ALLOWED = new Set(READ_ONLY_COMMANDS.map((a) => a.join("\u0000")));

function homeDir(env = process.env) {
  return env.TASKMARKET_HOME || path.join(env.PERSIST_DIR || "./data", "taskmarket-home");
}

/** Path of the installed CLI, or null (it is an optionalDependency, so it may be absent). */
function findBin(root = process.cwd(), exists = fs.existsSync) {
  const candidates = [path.join(root, "node_modules", ".bin", "taskmarket")];
  if (process.platform === "win32") candidates.unshift(path.join(root, "node_modules", ".bin", "taskmarket.cmd"));
  return candidates.find((p) => exists(p)) || null;
}

/** Minimal environment for third-party code: nothing from this process' secrets. */
function sandboxEnv(home, base = process.env) {
  return { PATH: base.PATH || "/usr/local/bin:/usr/bin:/bin", HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, ".config"), NODE_ENV: "production", CI: "1" };
}

/**
 * Runs one allow-listed read-only command. Resolves { code, stdout, stderr, timedOut }; never rejects.
 * @param {string[]} args
 */
function runCli(args, { bin = findBin(), home = homeDir(), timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    if (!ALLOWED.has(args.join("\u0000"))) return resolve({ code: null, stdout: "", stderr: `refused: "${args.join(" ")}" is not an allow-listed read-only command`, timedOut: false });
    if (!bin) return resolve({ code: null, stdout: "", stderr: "taskmarket CLI is not installed (optional dependency @lucid-agents/taskmarket missing)", timedOut: false });
    try { fs.mkdirSync(home, { recursive: true }); } catch { /* spawn will report real problems */ }
    let stdout = "", stderr = "", done = false, timedOut = false;
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); };
    let child;
    try {
      child = spawnImpl(bin, args, { env: sandboxEnv(home), cwd: home, stdio: ["ignore", "pipe", "pipe"], shell: false });
    } catch (err) {
      return resolve({ code: null, stdout: "", stderr: `spawn failed: ${err.message}`, timedOut: false });
    }
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch { /* already gone */ } finish(null); }, timeoutMs);
    const add = (cur, chunk) => (cur.length < MAX_OUTPUT ? cur + String(chunk).slice(0, MAX_OUTPUT - cur.length) : cur);
    child.stdout && child.stdout.on("data", (c) => { stdout = add(stdout, c); });
    child.stderr && child.stderr.on("data", (c) => { stderr = add(stderr, c); });
    child.on("error", (err) => { stderr = add(stderr, `process error: ${err.message}`); finish(null); });
    child.on("close", (code) => finish(code));
  });
}

/**
 * Task-list extraction. Real shape (observed 2026-12-14): `{"ok":true,"data":{"tasks":[...], ...}}`.
 * Also accepts a bare array or a top-level `tasks`. Returns null when the text is not JSON or holds no list.
 */
function parseTaskList(stdout) {
  let j;
  try { j = JSON.parse(String(stdout).trim()); } catch { return null; }
  if (Array.isArray(j)) return j;
  const pick = (o) => { if (o && typeof o === "object") for (const k of ["tasks", "items", "results"]) if (Array.isArray(o[k])) return o[k]; return null; };
  return pick(j) || (j && pick(j.data)) || (j && Array.isArray(j.data) ? j.data : null);
}

/** Facts only (no guessing): reward in USDC (6 decimals, as the CLI prints raw units), mode, days left, stake, short text. */
function summarizeTasks(tasks, now = Date.now()) {
  const rows = tasks.map((t) => {
    const usd = Number(t.reward) / 1e6;
    const days = t.expiryTime ? (Date.parse(t.expiryTime) - now) / 86400000 : null;
    return { ref: t.referenceCode || String(t.id || "").slice(0, 10), mode: t.mode || "?", usd: Number.isFinite(usd) ? usd : null, days: days === null ? null : Math.round(days * 10) / 10, stake: !!t.stakeRequired, pwd: !!t.hasAccessPassword, chain: t.chainName || "?", text: clip(t.description, 110) };
  });
  const byMode = {};
  for (const r of rows) byMode[r.mode] = (byMode[r.mode] || 0) + 1;
  const usds = rows.map((r) => r.usd).filter((x) => x !== null).sort((a, b) => a - b);
  const sum = usds.reduce((a, b) => a + b, 0);
  const median = usds.length ? usds[Math.floor(usds.length / 2)] : null;
  return { count: rows.length, byMode, staked: rows.filter((r) => r.stake).length, passworded: rows.filter((r) => r.pwd).length, totalUsd: Math.round(sum * 100) / 100, medianUsd: median, maxUsd: usds.length ? usds[usds.length - 1] : null, rows };
}

const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

/** Runs every read-only command once and LOGS what the CLI really prints. Never throws. */
async function probeTaskmarket({ log = console, run = runCli, env = process.env } = {}) {
  if (env.TASKMARKET_PROBE !== "true") return null;
  const bin = findBin();
  log.log(`[taskmarket] probe start (cli=${bin ? "installed" : "NOT installed"}, home=${homeDir(env)})`);
  if (!bin) return [];
  const results = [];
  for (const args of READ_ONLY_COMMANDS) {
    const r = await run(args);
    results.push({ args, ...r });
    const isList = args.includes("list") && args.includes("--status");
    const tasks = isList ? parseTaskList(r.stdout) : undefined;
    const isHelp = args[args.length - 1] === "--help";
    if (isList && tasks) {
      const sm = summarizeTasks(tasks);
      let top = {}; try { const j = JSON.parse(String(r.stdout).trim()); top = { dataKeys: j && j.data ? Object.keys(j.data) : [], taskKeys: Object.keys(tasks[0] || {}) }; } catch { /* summary below still logs */ }
      log.log(`[taskmarket] open tasks on base: count=${sm.count} byMode=${JSON.stringify(sm.byMode)} staked=${sm.staked} passworded=${sm.passworded} totalUsd=${sm.totalUsd} medianUsd=${sm.medianUsd} maxUsd=${sm.maxUsd} dataKeys=${JSON.stringify(top.dataKeys)} taskKeys=${JSON.stringify(top.taskKeys)}`);
      const byReward = [...sm.rows].sort((a, b) => (b.usd || 0) - (a.usd || 0)).slice(0, 25);
      for (let i = 0; i < byReward.length; i += 5) log.log(`[taskmarket] top-rewards ${i + 1}-${i + 5}: ` + byReward.slice(i, i + 5).map((x) => `${x.ref} ${x.mode} $${x.usd} ${x.days}d${x.stake ? " STAKE" : ""}${x.pwd ? " PWD" : ""} "${x.text}"`).join(" | "));
      continue;
    }
    log.log(`[taskmarket] \`${args.join(" ")}\` -> exit=${r.code}${r.timedOut ? " TIMEOUT" : ""}${tasks !== undefined ? ` json_tasks=${tasks ? tasks.length : "not-json"}` : ""} stdout="${clip(r.stdout, isHelp ? 2600 : 1800)}" stderr="${clip(r.stderr, 500)}"`);
  }
  return results;
}

module.exports = { runCli, probeTaskmarket, parseTaskList, summarizeTasks, sandboxEnv, findBin, homeDir, READ_ONLY_COMMANDS };
