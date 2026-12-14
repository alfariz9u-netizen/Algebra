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

const MAX_OUTPUT = 100 * 1024;
const DEFAULT_TIMEOUT_MS = 60 * 1000;

/**
 * The ONLY command lines this module will run. Stage 1b: everything is either `--help` (prints usage, changes nothing)
 * or a plain read (`task list`, `capabilities`). Evidence from the first probe (2026-12-13 23:56 UTC): the CLI needs
 * `--network <name>` (or TASKMARKET_NETWORK); its keystore lives at $HOME/.taskmarket/keystore.json; `wallet import`
 * exists for an existing private key; errors come back as JSON `{"ok":false,"error":...}` on stderr.
 */
const READ_ONLY_COMMANDS = [
  ["--network", "base", "task", "list", "--status", "open"],
  ["--network", "base", "capabilities"],
  ["start", "--help"],
  ["init", "--help"],
  ["wallet", "--help"],
  ["wallet", "import", "--help"],
  ["legal", "--help"],
  ["task", "get", "--help"],
  ["task", "claim", "--help"],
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

/** Tolerant list extraction for stage 2 (array, or an object holding one). Returns null when it is not JSON. */
function parseTaskList(stdout) {
  let j;
  try { j = JSON.parse(String(stdout).trim()); } catch { return null; }
  if (Array.isArray(j)) return j;
  if (j && typeof j === "object") for (const k of ["tasks", "items", "data", "results"]) if (Array.isArray(j[k])) return j[k];
  return null;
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
    log.log(`[taskmarket] \`${args.join(" ")}\` -> exit=${r.code}${r.timedOut ? " TIMEOUT" : ""}${tasks !== undefined ? ` json_tasks=${tasks ? tasks.length : "not-json"}` : ""} stdout="${clip(r.stdout, isHelp ? 2600 : 1800)}" stderr="${clip(r.stderr, 500)}"`);
  }
  return results;
}

module.exports = { runCli, probeTaskmarket, parseTaskList, sandboxEnv, findBin, homeDir, READ_ONLY_COMMANDS };
