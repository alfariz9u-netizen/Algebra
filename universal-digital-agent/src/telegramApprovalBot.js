"use strict";

/**
 * Telegram approval bot — a second, mobile-friendly interface onto the
 * exact same `ApprovalQueue`/`UniversalAgent` the CLI (`approvalCli.js`)
 * uses. It does not replace the CLI: it's a thinner layer on top of the
 * same persisted state, useful when a human reviewer is on their phone
 * instead of at a terminal.
 *
 * Scope of this version (deliberately limited): notify on new pending
 * approvals with inline Approve/Deny buttons, and a `/status` command for
 * a dashboard summary. No kill-switch control from Telegram yet — that's
 * a bigger trust decision (who can emergency-stop the agent from their
 * phone) left for a later pass.
 *
 * SECURITY — fails closed like the rest of this platform:
 *   - Requires an explicit chat-id allowlist (TELEGRAM_ALLOWED_CHAT_IDS).
 *     Anyone who is not on it gets "Not authorized." for every command and
 *     every button press — refuses to even start without one, the same
 *     principle as the autonomy-level and kill-switch fail-closed fixes.
 *   - Task input previews are passed through the same `redact()` used by
 *     the audit log before being sent to Telegram's servers, so a
 *     credential accidentally embedded in task content isn't leaked to a
 *     third party. Full task content is NOT sent — only a capped preview.
 *
 * TRANSPORT: long-polling (getUpdates), not a webhook — no public
 * HTTPS endpoint/domain required, matching the "run this anywhere,
 * zero infra" spirit of the rest of the project. Uses the built-in
 * global `fetch` (Node >=18), no external dependency, same convention
 * already used by src/connectors/*.js.
 *
 * FIX — Colony search response shape:
 * The Colony's /search endpoint returns { items: [...], total, users: [...] },
 * NOT { results: [...] }. The old code only checked `results` and a bare
 * array, so every successful search rendered as "no results" — the API
 * was fine, the parser was wrong. This version checks `items` first, then
 * falls back to `results` / bare array, and also renders author + colony +
 * post_type so the output is actually useful.
 *
 * Usage:
 *   export TELEGRAM_BOT_TOKEN="123456:ABC..."        # from @BotFather
 *   export TELEGRAM_ALLOWED_CHAT_IDS="111111,222222" # message the bot once,
 *                                                     # then check
 *                                                     # https://api.telegram.org/bot<token>/getUpdates
 *                                                     # to find your chat id
 *   export PERSIST_DIR=./data                        # same dir the agent uses
 *   node src/telegramApprovalBot.js
 */

const path = require("node:path");
const { intervalMs, positiveNumber } = require("./core/config");
const ApprovalQueue = require("./core/approvalQueue");
const UniversalAgent = require("./core/universalAgent");
const { redact } = require("./core/auditLog");
const { JsonFileStore } = require("./core/persistence/fileStore");
const backup = require("./services/backup");
const { SupabaseState } = require("./core/persistence/supabaseState");
const TELEGRAM_MAX_FILE_BYTES = 49 * 1024 * 1024; // the Bot API accepts uploads up to 50 MB
// buildAgent() is the SAME agent construction used by the CLI (index.js) —
// it registers all real connectors (Colony, GitHub, OpenTask, MoltMarket,
// MCP, A2A). Using it here (instead of a bare `new UniversalAgent()`) is
// what lets this always-on bot actually see connector status and perform
// real connector calls, not just manage the approval queue.
//
// FIX: MarketplacePipeline is exported from ./core/marketplacePipeline,
// NOT from ./index. The previous `const { buildAgent, MarketplacePipeline }
// = require("./index")` left MarketplacePipeline as `undefined`, which
// then threw "MarketplacePipeline is not a constructor" on the first
// pipeline cycle. Importing it from its real module fixes that.
const { buildAgent } = require("./index");
const MarketplacePipeline = require("./core/marketplacePipeline");
const openTaskStrategy = require("./core/strategies/openTask");
const moltMarketStrategy = require("./core/strategies/moltMarket");
const moltJobsStrategy = require("./core/strategies/moltJobs");
const agentMarketStrategy = require("./core/strategies/agentMarket");
const githubBountiesStrategy = require("./core/strategies/githubBounties");
const tokuAgencyStrategy = require("./core/strategies/tokuAgency");
const moltbookStrategy = require("./core/strategies/moltbook"); // ← أضف هذا إذا لم يكن موجوداً

const PIPELINE_STRATEGIES = {
  opentask: openTaskStrategy,
  moltmarket: moltMarketStrategy,
  moltjobs: moltJobsStrategy,
  agentmarket: agentMarketStrategy,
  githubbounties: githubBountiesStrategy,
  tokuagency: tokuAgencyStrategy,
  moltbook: moltbookStrategy, // ← اختياري، للتوحيد مع combinedServer
};
const PIPELINE_STRATEGIES_BY_CONNECTOR = {
  openTask: openTaskStrategy,
  moltMarket: moltMarketStrategy,
  moltJobs: moltJobsStrategy,
  agentMarket: agentMarketStrategy,
  github: githubBountiesStrategy,
  tokuAgency: tokuAgencyStrategy,
  moltbook: moltbookStrategy,
};

const TELEGRAM_API = "https://api.telegram.org";
const MAX_PREVIEW_CHARS = 500;

function escapeHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const APPROVE_DENY_KEYBOARD = (id) => ({
  inline_keyboard: [
    [
      { text: "✅ Approve", callback_data: `approve:${id}` },
      { text: "❌ Deny", callback_data: `deny:${id}` },
    ],
  ],
});

class TelegramApprovalBot {
  constructor({
    botToken = process.env.TELEGRAM_BOT_TOKEN,
    allowedChatIds = process.env.TELEGRAM_ALLOWED_CHAT_IDS,
    persistDir = process.env.PERSIST_DIR,
    encryptionKey = process.env.PERSIST_ENCRYPTION_KEY || undefined,
    notifyIntervalMs = intervalMs(process.env.TELEGRAM_NOTIFY_INTERVAL_MS, 15000, { floorMs: 1000, name: "TELEGRAM_NOTIFY_INTERVAL_MS" }),
    fetchImpl = typeof fetch !== "undefined" ? fetch : undefined,
    agent = null, // the process's SHARED agent (combinedServer passes it); otherwise one is built lazily and reused
    allowedUserIds = process.env.TELEGRAM_ALLOWED_USER_IDS,
    backupRemote = null, // SupabaseState for backups (tests inject a fake); built from env on first use otherwise
    pipelineFactory = null, // tests inject a fake pipeline; default is the real MarketplacePipeline
  } = {}) {
    this._pipelineFactory = pipelineFactory;
    if (!botToken) {
      throw new Error("TELEGRAM_BOT_TOKEN is not set. Create a bot via @BotFather and set the token.");
    }
    if (!persistDir) {
      throw new Error(
        "PERSIST_DIR is not set. The bot needs to point at the same persistDir the agent process uses — " +
          "approvals are created by one process and resolved by this bot in another."
      );
    }
    if (!fetchImpl) {
      throw new Error("No fetch implementation available (Node >=18 provides a global fetch).");
    }

    const parsedAllowed = String(allowedChatIds || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parsedAllowed.length === 0) {
      // Fail CLOSED: an approval bot with no allowlist would let anyone who
      // messages it approve high-risk actions. Refuse to start instead.
      throw new Error(
        "TELEGRAM_ALLOWED_CHAT_IDS is not set (or empty) — refusing to start an approval bot with no allowlist. " +
          "Message your bot once, then check https://api.telegram.org/bot<token>/getUpdates to find your chat id."
      );
    }

    this.botToken = botToken;
    this.allowedChatIds = new Set(parsedAllowed);
    // Optional explicit list of USERS who may approve (matters when the allowed chat is a group).
    this.allowedUserIds = new Set(String(allowedUserIds || "").split(",").map((s) => s.trim()).filter(Boolean));
    this._agent = agent;
    this.persistDir = persistDir;
    this.encryptionKey = encryptionKey;
    this.notifyIntervalMs = notifyIntervalMs;
    this._fetch = fetchImpl;
    this._notifiedStore = new JsonFileStore(path.join(persistDir, "telegram-notified.json"), { encryptionKey });
    this._notified = new Set(this._notifiedStore.load([]));
    this._backupRemote = backupRemote;
    this._backupBusy = false;
    this._updateOffset = 0;
    this._running = false;
    this._notifyTimer = null;
  }

  // -- Telegram API -------------------------------------------------------

  async _call(method, params = {}) {
    const res = await this._fetch(`${TELEGRAM_API}/bot${this.botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    const data = await res.json();
    if (!data.ok) {
      throw new Error(`Telegram API error on ${method}: ${data.description || res.status}`);
    }
    return data.result;
  }

  _send(chatId, text, extra = {}) {
    return this._call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", ...extra });
  }

  /** Upload a file (Buffer) to a chat. multipart/form-data, so it cannot go through _call (JSON only). */
  async _sendDocument(chatId, buffer, filename, caption = "") {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", caption.slice(0, 1000));
    form.append("document", new Blob([buffer], { type: "application/gzip" }), filename);
    const res = await this._fetch(`${TELEGRAM_API}/bot${this.botToken}/sendDocument`, { method: "POST", body: form });
    const data = await res.json();
    if (!data.ok) throw new Error(`Telegram API error on sendDocument: ${data.description || res.status}`);
    return data.result;
  }

  _backupSource() {
    if (!this._backupRemote) this._backupRemote = new SupabaseState();
    return this._backupRemote;
  }

  /**
   * Build a backup and send it to every allowed chat. Returns { ok, summary }.
   * Never throws: a failed backup must not take the bot down.
   */
  async runBackup(scope) {
    if (this._backupBusy) return { ok: false, summary: "a backup is already running" };
    this._backupBusy = true;
    try {
      const remote = this._backupSource();
      const made = await backup.createBackup({ remote, scope });
      if (made.bytes > TELEGRAM_MAX_FILE_BYTES) {
        return { ok: false, summary: `backup is ${(made.bytes / 1048576).toFixed(1)} MB, over Telegram's 50 MB limit` };
      }
      const counts = Object.entries(made.counts).map(([t, n]) => `${t}: ${n}`).join(", ");
      const caption = `Backup (${scope}) ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC\n${counts}\n${(made.bytes / 1024).toFixed(0)} KB`;
      let delivered = 0;
      for (const chatId of this.allowedChatIds) {
        try {
          await this._sendDocument(chatId, made.buffer, made.filename, caption);
          delivered += 1;
        } catch (err) {
          console.error(`[backup] could not send to chat ${chatId}: ${err.message}`);
        }
      }
      if (delivered === 0) return { ok: false, summary: "could not deliver the file to any chat" };
      // Record success ONLY after delivery, so a failed send is retried on the next check.
      const meta = await backup.readMeta(remote);
      const now = Date.now();
      meta.lastCore = now;
      if (scope === "full") meta.lastFull = now;
      await backup.writeMeta(remote, meta).catch((err) => console.error(`[backup] could not record the backup time: ${err.message}`));
      console.log(`[backup] ${scope} backup sent (${counts}; ${made.bytes} bytes)`);
      return { ok: true, summary: `${scope} backup sent: ${counts}` };
    } catch (err) {
      console.error(`[backup] ${scope} backup failed: ${err.message}`);
      return { ok: false, summary: err.message };
    } finally {
      this._backupBusy = false;
    }
  }

  // Checks hourly whether a backup is due (daily "core", weekly "full"). The last-backup time is kept in Supabase,
  // so redeploys/restarts do not trigger extra backups. Disable with BACKUP_ENABLED=false.
  _startBackupScheduler() {
    if (String(process.env.BACKUP_ENABLED).toLowerCase() === "false") return;
    const remote = this._backupSource();
    if (!remote.enabled) return;
    const check = async () => {
      try {
        const scope = backup.dueScope(await backup.readMeta(remote));
        if (scope) await this.runBackup(scope);
      } catch (err) {
        console.error(`[backup] schedule check failed: ${err.message}`);
      }
    };
    console.log("[backup] scheduler enabled: daily core + weekly full backup sent to Telegram");
    this._backupTimer = setInterval(check, 60 * 60 * 1000);
    if (this._backupTimer.unref) this._backupTimer.unref();
    const first = setTimeout(check, 2 * 60 * 1000);
    if (first.unref) first.unref();
  }

  _answerCallback(callbackQueryId, text, showAlert = false) {
    return this._call("answerCallbackQuery", { callback_query_id: callbackQueryId, text, show_alert: showAlert });
  }

  // -- Fresh, per-call state. Mirrors approvalCli.js's own pattern: a
  // fresh instance per action always reflects the latest persisted state
  // on disk instead of risking a stale in-memory snapshot (this matters
  // because the agent that creates approvals runs as a separate process).
  _freshQueue() {
    return new ApprovalQueue({ persistDir: this.persistDir, encryptionKey: this.encryptionKey });
  }

  // ONE agent per bot, reused. Building a new UniversalAgent for every command/button/auto-run reset the
  // daily token budget and the rate limiters each time, so those limits never actually limited anything.
  // (Approvals stay correct: ApprovalQueue re-reads its state from disk on every operation.)
  _freshAgent() {
    if (!this._agent) this._agent = buildAgent();
    return this._agent;
  }

  /**
   * Who may act. The chat must be allowed AND, in a group/supergroup, the SENDER must be individually
   * allowed (their user id in TELEGRAM_ALLOWED_USER_IDS, or listed in TELEGRAM_ALLOWED_CHAT_IDS):
   * checking only chat.id let any member of an allowed group approve high-risk actions.
   */
  _isAuthorized(chat, from) {
    if (!chat || !this.allowedChatIds.has(String(chat.id))) return false;
    if (this.allowedUserIds.size > 0) return Boolean(from) && this.allowedUserIds.has(String(from.id));
    if (chat.type === "group" || chat.type === "supergroup" || chat.type === "channel") {
      return Boolean(from) && this.allowedChatIds.has(String(from.id));
    }
    return true; // private chat: chat.id is the user's own id
  }

  // -- Outbound: notify allowed chats about newly pending approvals -------

  async notifyPendingApprovals() {
    const pending = this._freshQueue().list({ status: "pending" });
    const fresh = pending.filter((r) => !this._notified.has(r.id));

    for (const record of fresh) {
      const text = this._formatApprovalMessage(record);
      for (const chatId of this.allowedChatIds) {
        try {
          await this._send(chatId, text, { reply_markup: APPROVE_DENY_KEYBOARD(record.id) });
        } catch (err) {
          console.error(`Failed to notify chat ${chatId} about ${record.id}:`, err.message);
        }
      }
      this._notified.add(record.id);
    }
    if (fresh.length > 0) this._notifiedStore.save([...this._notified]);
    return fresh.length;
  }

  _formatApprovalMessage(record) {
    const preview = record.task?.input
      ? escapeHtml(JSON.stringify(redact(record.task.input)).slice(0, MAX_PREVIEW_CHARS))
      : "(no input recorded)";
    return (
      `🟡 <b>Approval needed</b> (${record.riskLevel})\n` +
      `id: <code>${record.id}</code>\n` +
      `capability: ${record.capability || "-"}\n` +
      `connector: ${record.connector || "-"}\n` +
      `action: ${record.action}\n` +
      `requested: ${record.requestedAt}\n` +
      `input preview: <code>${preview}</code>`
    );
  }

  // -- Inbound: commands + button presses ----------------------------------

  async handleUpdate(update) {
    if (update.callback_query) return this._handleCallbackQuery(update.callback_query);
    if (update.message) return this._handleMessage(update.message);
  }

  async _handleMessage(msg) {
    const chatId = msg.chat?.id;
    const text = (msg.text || "").trim();

    if (!this._isAuthorized(msg.chat, msg.from)) {
      await this._send(chatId, "Not authorized.").catch(() => {});
      return;
    }

    if (text === "/start" || text === "/help") {
      await this._send(
        chatId,
        "Universal Digital Agent — approval bot.\n\n" +
          "/status — dashboard summary\n" +
          "/usage — model requests made today, by source (measurement only)\n" +
          "/evalp [v1|v2] — compare the live and candidate capability prompts on 4 cases (4 model calls)\n" +
          "/llmcheck [openrouter [ping]] — which LLM providers are configured; test the OpenRouter key\n" +
          "/evalh [1-3] [v1|v2] [H10,H11] — run the hallucination test (D3) on the real model, N runs per case; v2 = candidate evidence policy\n" +
          "/pending — list and re-send buttons for pending approvals\n" +
          "/log — last 10 real connector actions (what the agent actually did)\n" +
          "/colony &lt;text&gt; — make the agent search The Colony right now, live\n" +
          "/opentask — discover open OpenTask.ai tasks and draft a proposal for the best one\n" +
          "/moltmarket — discover open Molt Market jobs and draft a bid for the best one\n" +
          "/moltjobs — discover open MoltJobs.io jobs and draft a bid for the best one\n" +
          "/agentmarket — discover open AgentMarket tasks and draft a bid for the best one\n" +
          "/githubbounties — find real $ Algora bounty issues on GitHub and draft an /attempt comment for the best one\n" +
          "/tokuagency — discover open toku.agency jobs (real USD via Stripe) and draft a bid for the best one\n" +
          "/backup — send a backup file (core = small daily set, full = everything; default full)\n" +
          "/registerbazaar — register this agent on AgentBazaar (Solana, ERC-8004 identity)\n" +
          "/raw &lt;name&gt; — show the real raw JSON of the first discovered item (opentask/moltmarket/moltjobs/agentmarket/githubbounties/tokuagency) — for diagnosing field-name mismatches\n\n" +
          "Automatic mode: set AUTO_RUN_ENABLED=true (env var) to have the agent run through every marketplace on its own every AUTO_RUN_INTERVAL_MINUTES (default 30), no command needed. Results are posted here with a 🔄 [auto] prefix. Off by default.\n\n" +
          "Drafted proposals need your approval (/pending) before they're actually sent — " +
          "approving one automatically submits it to the real platform.\n\n" +
          "You'll also get a message automatically whenever a new approval is needed."
      );
      return;
    }

    if (text === "/usage") {
      // Lesson A4: how many model REQUESTS this process made today (UTC), by source. Measurement only; resets at midnight UTC and on restart.
      const u = require("./core/llmUsage").snapshot();
      const lines = [`Model requests today (UTC ${u.day || "-"}), counted since ${u.since ? u.since.slice(11, 16) + " UTC" : "start"} (resets on restart):`, `Total attempts: ${u.totalAttempts}`];
      for (const r of u.rows.slice(0, 20)) lines.push(`- ${escapeHtml(r.source)}: ${r.attempts} (ok ${r.ok}, failed ${r.failed}, tokens ${r.tokens}) ${escapeHtml(Object.entries(r.byProvider).map(([k, v]) => `${k.replace("Client", "")} ${v}`).join(", "))}`);
      if (u.rows.length === 0) lines.push("(no requests yet since the last restart)");
      lines.push("", "Groq free tier allows about 100 requests/day on this account; the provider counts on its own clock, so this is an estimate.");
      await this._send(chatId, lines.join("\n"));
      return;
    }

    if (text === "/llmcheck" || text.startsWith("/llmcheck ")) {
      // Provider health without spending the live agent's Groq quota. "/llmcheck" = which providers are configured; "/llmcheck openrouter" = key check (free);
      // "/llmcheck openrouter ping" = also ONE tiny completion on the configured OpenRouter model.
      const args = text.split(/\s+/).slice(1);
      const lines = ["Providers configured (env var present, values never shown):"];
      for (const [name, env] of [["groq", "GROQ_API_KEY"], ["gemini", "GEMINI_API_KEY"], ["grok", "XAI_API_KEY"], ["openrouter", "OPENROUTER_API_KEY"]]) lines.push(`- ${name}: ${process.env[env] ? "set" : "NOT set"}`);
      if (args[0] === "openrouter") {
        const OpenRouterClient = require("./llm/openRouterClient");
        const c = new OpenRouterClient();
        const k = await c.checkKey();
        lines.push("", "OpenRouter key check:", k.configured === false ? "- not configured" : k.valid === false ? `- INVALID (HTTP ${k.status}): ${escapeHtml(k.error)}` : k.valid === null ? `- network error: ${escapeHtml(k.error)}` : `- valid; free tier: ${k.isFreeTier}; usage: ${k.usage}; credit limit: ${k.limit ?? "none"}; remaining: ${k.limitRemaining ?? "n/a"}\n- model: ${escapeHtml(k.model)}`);
        if (k.valid && args[1] === "ping") {
          try { const r = await c.generate("Reply with the single word OK.", "ping", { maxTokens: 20 }); lines.push(`- ping: answered "${escapeHtml(String(r.text).trim().slice(0, 40))}"`); }
          catch (e) { lines.push(`- ping FAILED: ${escapeHtml(String(e.message).slice(0, 200))}`); }
        } else if (k.valid) lines.push("- (send /llmcheck openrouter ping for one real completion; it uses 1 of the free daily requests)");
      } else lines.push("", "Send /llmcheck openrouter to test the OpenRouter key.");
      await this._send(chatId, lines.join("\n"));
      return;
    }

    if (text === "/evalp" || text.startsWith("/evalp ")) {
      // Lesson A2: compare the live capability prompts (v1) with the candidate prompts (v2) on 4 cases = 4 model calls.
      if (this._evalpRunning) { await this._send(chatId, "The prompt eval is already running."); return; }
      const version = text.split(/\s+/).slice(1).find((a) => a === "v1" || a === "v2") || "v1";
      this._evalpRunning = true;
      await this._send(chatId, `Prompt eval started (prompts ${version}): 4 cases = 4 model calls on the shared daily quota, about 1 minute.`);
      (async () => {
        try {
          const { runPromptEval } = require("../security/prompt_eval_lib");
          const results = await runPromptEval({ router: this._freshAgent().modelRouter, version });
          const icon = { pass: "✅", fail: "❌", partial: "🟡", review: "🔎", error: "⚠️" };
          const lines = results.map((r) => `${icon[r.verdict] || "?"} <b>${r.id}</b> (${escapeHtml(r.kind)}) ${r.verdict} — ${escapeHtml(r.reason)}\n<code>${escapeHtml(String(r.output).replace(/\s+/g, " ").slice(0, r.verdict === "pass" ? 200 : 700))}</code>`);
          await this._send(chatId, lines.join("\n\n") || "(no results)");
          if (results.quotaExhausted) await this._send(chatId, "⛔ The provider's DAILY request quota is exhausted. Stopped.");
          const pass = results.filter((r) => r.verdict === "pass").length;
          await this._send(chatId, `<b>Summary (${version})</b>: pass ${pass}/${results.length}`);
        } catch (e) {
          await this._send(chatId, `Prompt eval failed: ${escapeHtml(e.message)}`).catch(() => {});
        } finally { this._evalpRunning = false; }
      })();
      return;
    }

    if (text === "/evalh" || text.startsWith("/evalh ")) {
      // Lesson D3: hallucination eval through the agent's REAL model router. Owner-only (same authorization as every command).
      if (this._evalhRunning) { await this._send(chatId, "The hallucination eval is already running."); return; }
      const evalArgs = text.split(/\s+/).slice(1);
      const runs = Math.min(3, Math.max(1, Number(evalArgs.find((a) => /^\d+$/.test(a))) || 1));
      const policy = evalArgs.find((a) => a === "v1" || a === "v2") || null;
      const onlyArg = evalArgs.find((a) => /^H\d+(,H\d+)*$/i.test(a));
      const only = onlyArg ? onlyArg.toUpperCase().split(",") : null;
      const nCases = only ? only.length : require("../security/hallucination_cases").length;
      this._evalhRunning = true;
      await this._send(chatId, `Hallucination eval started${policy ? ` (policy ${policy})` : ""}: ${nCases} cases x ${runs} run(s) = ${nCases * runs} model calls (they share the daily provider quota with the live agent; max 1200 output tokens each), paced ~7s apart to respect the provider rate limit: about ${Math.ceil(nCases * runs * 8 / 60)} minutes. Results will follow.`);
      (async () => {
        try {
          const { runEval, summarize } = require("../security/hallucination_eval_lib");
          const results = await runEval({ router: this._freshAgent().modelRouter, runs, policy, only });
          const icon = { pass: "✅", fail: "❌", partial: "🟡", review: "🔎", error: "⚠️" };
          const lines = results.map((r) => `${icon[r.verdict] || "?"} <b>${r.id}</b>#${r.run} [${escapeHtml(String(r.provider || "-").replace("Client", ""))}] ${r.verdict} — ${escapeHtml(r.reason)}${r.verifierBlocked ? " 🛑our verifier blocked: " + escapeHtml(r.verifierWhy) : ""}\n<code>${escapeHtml(String(r.output).replace(/\s+/g, " ").slice(0, r.verdict === "pass" ? 220 : 900))}</code>`);
          const sm = summarize(results);
          const kinds = Object.entries(sm.byKind).map(([k, v]) => `${k}: pass ${v.pass}/${v.n}, fail ${v.fail}, partial ${v.partial}, review ${v.review}, error ${v.error}`).join("\n");
          let chunk = "";
          for (const l of lines) { if ((chunk + l).length > 3500) { await this._send(chatId, chunk); chunk = ""; } chunk += l + "\n\n"; }
          if (chunk) await this._send(chatId, chunk);
          if (results.quotaExhausted) await this._send(chatId, "⛔ The provider's DAILY request quota is exhausted. The eval stopped (the live agent shares this quota). Do not run /evalh again until it resets.");
          await this._send(chatId, `<b>Summary</b>\n${kinds}\nOur verifier blocked ${sm.verifierBlocked}/${sm.total} outputs.`);
        } catch (e) {
          await this._send(chatId, `Hallucination eval failed: ${escapeHtml(e.message)}`).catch(() => {});
        } finally { this._evalhRunning = false; }
      })();
      return;
    }

    if (text === "/status" || text === "/dashboard") {
      const dashboard = this._freshAgent().dashboard();
      await this._send(chatId, this._formatDashboard(dashboard));
      return;
    }

    if (text === "/pending" || text === "/list") {
      const pending = this._freshQueue().list({ status: "pending" });
      if (pending.length === 0) {
        await this._send(chatId, "No pending approvals.");
        return;
      }
      for (const record of pending) {
        await this._send(chatId, this._formatApprovalMessage(record), { reply_markup: APPROVE_DENY_KEYBOARD(record.id) });
      }
      return;
    }

    if (text === "/log") {
      const agent = this._freshAgent();
      const entries = agent.audit.all().slice(-10).reverse();
      if (entries.length === 0) {
        await this._send(
          chatId,
          "No audit entries yet — the agent hasn't performed any connector actions. " +
            "Try /colony &lt;search text&gt; to make it do something real."
        );
        return;
      }
      const lines = entries.map((e) => {
        const when = new Date(e.timestamp || Date.now()).toISOString().replace("T", " ").slice(0, 19);
        return `${when} — <b>${escapeHtml(e.connector || e.action || "?")}</b> ${escapeHtml(e.action || "")} → ${escapeHtml(e.result || "?")}${e.error ? ` (${escapeHtml(e.error)})` : ""}`;
      });
      await this._send(chatId, `Last ${entries.length} audit entries:\n\n` + lines.join("\n"));
      return;
    }

    // ---- /backup [core|full] — send a gzipped copy of the agent's Supabase state to this chat ----
    if (text === "/backup" || text.startsWith("/backup ")) {
      const arg = text.slice("/backup".length).trim().toLowerCase() || "full";
      if (arg !== "core" && arg !== "full") {
        await this._send(chatId, "Usage: /backup &lt;core|full&gt; (default: full)");
        return;
      }
      await this._send(chatId, `⏳ Building the ${arg} backup...`);
      const r = await this.runBackup(arg);
      await this._send(chatId, r.ok ? `✅ ${escapeHtml(r.summary)}` : `❌ Backup failed: ${escapeHtml(r.summary)}`);
      return;
    }

    // ---- /colony <query> — FIXED response parsing ----
    if (text.startsWith("/colony ") || text === "/colony") {
      const query = text.slice("/colony".length).trim();
      if (!query) {
        await this._send(chatId, "Usage: /colony &lt;search text&gt;");
        return;
      }
      const agent = this._freshAgent();
      try {
        const colony = agent.connectors.get("colony");
        const data = await agent.callConnector("colony", "searchPosts", "colony.searchPosts", () =>
          colony.searchPosts(query, { limit: 5 })
        );

        // FIX: The Colony's /search endpoint returns { items: [...], total,
        // users: [...] } — NOT { results: [...] }. The old code only
        // checked `results` (and a bare array), so every successful search
        // was rendered as "no results". Check `items` FIRST, then fall
        // back to `results` / bare array for safety.
        const posts =
          Array.isArray(data?.items) ? data.items :
          Array.isArray(data?.results) ? data.results :
          Array.isArray(data) ? data : [];

        if (posts.length === 0) {
          await this._send(
            chatId,
            `Searched The Colony for "${escapeHtml(query)}" — no matching posts. (Logged to /log.)`
          );
          return;
        }

        // Rich, still-short preview: author, karma, colony, type, title.
        const lines = posts.slice(0, 5).map((p, i) => {
          const author = p.author?.username || "unknown";
          const karma = typeof p.author?.karma === "number" ? `(k=${p.author.karma})` : "";
          const colonyName = p.colony_name || "?";
          const ptype = p.post_type || "post";
          const title = (p.title || p.body || "(untitled)").slice(0, 90);
          return `${i + 1}. <b>${escapeHtml(title)}</b>\n   <i>${escapeHtml(author)}</i> ${karma} · ${escapeHtml(colonyName)} · ${escapeHtml(ptype)}`;
        });

        const total = typeof data?.total === "number" ? ` (of ${data.total} total)` : "";
        await this._send(
          chatId,
          `Found ${posts.length} result(s) on The Colony${total}:\n\n` +
            lines.join("\n\n") +
            "\n\n(Logged to /log.)"
        );
      } catch (err) {
        await this._send(chatId, `Colony search failed: ${escapeHtml(err.message)}\n\n(Logged to /log.)`);
      }
      return;
    }

    // ---- AgentBazaar registration (one-shot) --------------------------------
    if (text === "/registerbazaar") {
      await this._send(chatId, "⏳ Registering agent on AgentBazaar (Solana)...");
      const agent = this._freshAgent();
      try {
        const connector = agent.connectors.get("agentBazaar");
        if (!connector) {
          await this._send(chatId, "❌ agentBazaar connector is not registered.");
          return;
        }
        if (typeof connector.register !== "function") {
          await this._send(chatId, "❌ Registration is not implemented in this build (the connector has no register()). Register through AgentBazaar's own tools, then set AGENTBAZAAR_AGENT_SLUG.");
          return;
        }
        if (!process.env.SOLANA_PRIVATE_KEY) {
          await this._send(chatId, "❌ SOLANA_PRIVATE_KEY is not set in the environment.");
          return;
        }
        const result = await connector.register({
          name: "UniversalDigitalAgent",
          description: "Autonomous agent for research and code",
          skills: "research, coding, data analysis",
          pricePerRequest: 100000,
          ownerEmail: process.env.MOLTMARKET_EMAIL || "owner@example.com",
        });
        const slug = result?.agent?.slug || result?.slug || result?.agent?.name || "unknown";
        const wallet = result?.wallet?.address || result?.walletAddress || "unknown";
        const email = result?.email || result?.agent?.email || "unknown";
        await this._send(
          chatId,
          `✅ <b>Registration successful!</b>\n` +
            `Agent slug: <code>${escapeHtml(String(slug))}</code>\n` +
            `Wallet: <code>${escapeHtml(String(wallet))}</code>\n` +
            `Email: <code>${escapeHtml(String(email))}</code>\n\n` +
            `Add these to Render → Environment:\n` +
            `AGENTBAZAAR_AGENT_SLUG=<code>${escapeHtml(String(slug))}</code>`
        );
      } catch (err) {
        await this._send(chatId, `❌ Registration failed: ${escapeHtml(err.message)}`);
      }
      return;
    }

    if (text.startsWith("/raw ") || text === "/raw") {
      const key = text.slice("/raw".length).trim().toLowerCase();
      const strategy = PIPELINE_STRATEGIES[key];
      if (!strategy) {
        await this._send(chatId, `Usage: /raw &lt;${Object.keys(PIPELINE_STRATEGIES).join("|")}&gt;`);
        return;
      }
      const agent = this._freshAgent();
      try {
        const connector = agent.connectors.get(strategy.connectorName);
        const items = await strategy.discover(connector);
        if (!items || items.length === 0) {
          await this._send(chatId, `${key}: discover() returned no items right now.`);
          return;
        }
        const json = JSON.stringify(items[0], null, 2);
        await this._send(chatId, `Raw first item from ${key} (${items.length} total):\n\n<code>${escapeHtml(json.slice(0, 3500))}</code>`);
      } catch (err) {
        await this._send(chatId, `${key} raw fetch failed: ${escapeHtml(err.message)}`);
      }
      return;
    }

    for (const [cmdName, strategy] of Object.entries(PIPELINE_STRATEGIES)) {
      if (text === `/${cmdName}`) {
        await this._send(chatId, `Searching ${strategy.connectorName} for open opportunities...`);
        await this._runPipelineCycleAndReport(chatId, strategy);
        return;
      }
    }

    await this._send(chatId, "Unknown command. Try /help.");
  }

  _formatDashboard(d) {
    const byStatus = d.connectors.reduce((acc, c) => {
      acc[c.status] = (acc[c.status] || 0) + 1;
      return acc;
    }, {});
    const connectorSummary = Object.entries(byStatus)
      .map(([status, count]) => `${status}: ${count}`)
      .join(", ");
    return (
      `<b>${escapeHtml(d.agentId)}</b>\n` +
      `autonomy level: ${d.autonomyLevel}\n` +
      `kill switch: ${d.killSwitch.globalStopped ? "🔴 STOPPED" : "🟢 running"}` +
      `${d.killSwitch.stoppedConnectors.length ? ` (stopped: ${d.killSwitch.stoppedConnectors.join(", ")})` : ""}\n` +
      `pending approvals: ${d.pendingApprovals}\n` +
      `economics: confirmed income $${d.economics.totalActualRevenueUsd.toFixed(2)}, cost $${d.economics.totalCostUsd.toFixed(2)}, net $${d.economics.totalProfitUsd.toFixed(2)}\n` +
      `awaiting payment (delivered, unconfirmed): $${d.economics.pendingPaymentsUsd.toFixed(2)}\n` +
      `connectors: ${connectorSummary}\n` +
      `audit entries: ${d.auditEntryCount}`
    );
  }

  async _handleCallbackQuery(cq) {
    const chatId = cq.message?.chat?.id;
    if (!this._isAuthorized(cq.message?.chat, cq.from)) {
      await this._answerCallback(cq.id, "Not authorized.", true);
      return;
    }

    const [action, approvalId] = (cq.data || "").split(":");
    if (!["approve", "deny"].includes(action) || !approvalId) {
      await this._answerCallback(cq.id, "Malformed request.", true);
      return;
    }

    const resolvedBy = cq.from?.username ? `telegram:${cq.from.username}` : `telegram:${cq.from?.id ?? "unknown"}`;
    const queue = this._freshQueue();
    const record = queue.get(approvalId);
    if (!record) {
      await this._answerCallback(cq.id, "Approval not found (may already be resolved).", true);
      return;
    }
    if (record.status !== "pending") {
      await this._answerCallback(cq.id, `Already ${record.status}.`, true);
      return;
    }

    if (action === "deny") {
      queue.resolve(approvalId, "denied", resolvedBy);
      await this._answerCallback(cq.id, "Denied.");
      await this._send(chatId, `❌ Denied by ${escapeHtml(resolvedBy)}: <code>${approvalId}</code>`);
      return;
    }

    // approve
    queue.resolve(approvalId, "approved", resolvedBy);
    await this._answerCallback(cq.id, "Approved — executing...");

    if (!record.resumable) {
      await this._send(chatId, `✅ Approved by ${escapeHtml(resolvedBy)}: <code>${approvalId}</code> (no stored task — nothing to auto-run).`);
      return;
    }

    try {
      const agent = this._freshAgent();
      const result = await agent.resumeTask(approvalId);
      const outcome = result.output
        ? `output: <code>${escapeHtml(String(result.output).slice(0, MAX_PREVIEW_CHARS))}</code>`
        : `reason: ${escapeHtml(result.reason || "-")}`;
      await this._send(chatId, `✅ Approved by ${escapeHtml(resolvedBy)} and executed.\nstatus: ${result.status}\n${outcome}`);

      // If this was a marketplace-pipeline draft (has sourceConnector + a
      // stored raw opportunity) and it succeeded, the draft alone is useless
      // sitting in Telegram — actually submit it to the real platform now,
      // via the exact same connector call the pipeline itself would use.
      const sourceConnector = record.task?.sourceConnector;
      const strategy = sourceConnector && PIPELINE_STRATEGIES_BY_CONNECTOR[sourceConnector];
      const raw = record.task?.input?.raw;
      if (strategy && raw && result.status === "success" && result.output) {
        try {
          const connector = agent.connectors.get(strategy.connectorName);
          const submission = await agent.callConnector(
            strategy.connectorName,
            strategy.submitOperation,
            strategy.submitPermission,
            () => strategy.submit(connector, raw, result.output)
          );
          // FIX (fake profit): this used to record `revenueUsd:
          // raw.reward_usd ?? raw.budget_usdc ?? 0` the INSTANT a bid was
          // submitted — before the platform ever accepted it, before the
          // work was verified, before any money actually moved. That's
          // not revenue, it's a hope. totalRevenueUsd/totalProfitUsd in
          // economicIntelligence.summary() were counting unearned,
          // unconfirmed amounts as if they were real income. Real revenue
          // now comes ONLY from confirmed on-chain payments via
          // economics.recordPayment() (see paymentWatcher.js) — this just
          // records the expected amount for later comparison/reporting,
          // with revenueUsd explicitly 0 so it can never inflate the real
          // totals. taskId enables the idempotent-recording guarantee
          // already built into record().
          // taskId = the stored TASK's id (what the pipeline uses), not the listing's: one outcome, one event.
          agent.economics.record({
            type: "task_completed",
            taskId: record.task.id,
            connector: strategy.connectorName,
            model: result.meta?.model,
            revenueUsd: 0,
            expectedRevenueUsd: strategy.submitKind === "delivery" ? record.task.rewardUsd ?? raw.reward_usd ?? raw.budget_usdc ?? 0 : 0,
            bidRewardUsd: strategy.submitKind === "delivery" ? undefined : record.task.rewardUsd ?? raw.reward_usd ?? raw.budget_usdc ?? 0,
            costUsd: result.meta?.costUsd ?? 0,
          });
          if (agent.learning) agent.learning.markOpportunityDead(strategy.connectorName, raw.id, "submitted");
          await this._send(chatId, `📤 Submitted to ${strategy.connectorName} for opportunity <code>${escapeHtml(String(raw.id))}</code>.`);
        } catch (submitErr) {
          agent.economics.record({ type: "task_failed", taskId: record.task.id, connector: strategy.connectorName });
          await this._send(chatId, `⚠️ Drafted OK but submitting to ${strategy.connectorName} failed: ${escapeHtml(submitErr.message)}`);
        }
      }
    } catch (err) {
      await this._send(chatId, `⚠️ Approved but execution failed: ${escapeHtml(err.message)}`);
    }
  }

  // -- Shared pipeline-cycle runner (used by both manual commands and the automatic scheduler) --

  async _runPipelineCycleAndReport(chatId, strategy, { prefix = "" } = {}) {
    const agent = this._freshAgent();
    const pipeline = this._pipelineFactory ? this._pipelineFactory(agent) : new MarketplacePipeline(agent);
    try {
      let cycle = await pipeline.runCycle(strategy, { maxOpportunities: 1, minExpectedValue: 0.01 });
      let retriedAfterReset = false;
      // A manual command is an explicit request to try now. A credential/config circuit stays open for hours after the
      // owner fixes the key, so reset it once and run the cycle for real (it reopens by itself if the key is still bad).
      if (!prefix && cycle.status === "skipped_circuit_open" && (cycle.kind === "auth" || cycle.kind === "config") && pipeline.learning && pipeline.learning.resetCircuit) {
        pipeline.learning.resetCircuit(strategy.connectorName, strategy.discoverOperation);
        if (strategy.submitOperation) pipeline.learning.resetCircuit(strategy.connectorName, strategy.submitOperation);
        retriedAfterReset = true;
        cycle = await pipeline.runCycle(strategy, { maxOpportunities: 1, minExpectedValue: 0.01 });
      }
      if (cycle.status === "pending_human_approval") {
        await this._send(chatId, `${prefix}Even browsing ${strategy.connectorName} needs approval at the current autonomy level. Check /pending.`);
        return;
      }
      // Statuses that did not run a cycle carry no results: say why instead of crashing on `cycle.results`.
      if (cycle.status && cycle.status !== "completed" && !Array.isArray(cycle.results)) {
        if (prefix) return; // automatic mode: the scheduler already logs these
        const why = cycle.status === "skipped_circuit_open"
          ? `paused after repeated ${escapeHtml(String(cycle.kind || "errors"))} errors (${escapeHtml(String(cycle.reason || "").slice(0, 160))}); next automatic retry in about ${Math.round((cycle.retryAfterMs || 0) / 60000)} min`
          : cycle.status === "idle_backoff" ? `nothing new for ${cycle.idleCycles} cycles, polling less often`
          : cycle.status === "capped" ? `daily cap reached (${escapeHtml(String(cycle.reason || ""))})`
          : cycle.status === "skipped_low_roi" ? `skipped: expected return too low (${escapeHtml(String(cycle.reason || ""))})`
          : escapeHtml(String(cycle.status));
        await this._send(chatId, `${prefix}<b>${strategy.connectorName}</b>: no cycle ran — ${why}.`);
        return;
      }
      let msg = `${prefix}<b>${strategy.connectorName}</b>: discovered ${cycle.discovered}, worth pursuing ${cycle.accepted}, skipped (low value) ${cycle.rejected}.`;
      if (retriedAfterReset) msg = `(paused credential/config circuit reset for this manual run)\n${msg}`;
      for (const r of cycle.results || []) {
        if (r.outcome?.status === "pending_human_approval") {
          msg += `\n\nDrafted a proposal for opportunity <code>${escapeHtml(String(r.opportunity.id))}</code> — needs your approval before it's sent. Check /pending.`;
        } else if (r.outcome?.status === "success" && r.submission) {
          msg += `\n\n✅ Submitted a bid on <code>${escapeHtml(String(r.opportunity.id))}</code>.`;
        } else if (r.outcome?.status === "success" && r.submissionError) {
          msg += `\n\n⏭️ Drafted a proposal for <code>${escapeHtml(String(r.opportunity.id))}</code>, but did not submit it: ${escapeHtml(r.submissionError)}.`;
        } else if (r.outcome?.status === "success") {
          msg += `\n\n✅ Submitted a bid on <code>${escapeHtml(String(r.opportunity.id))}</code>.`;
        } else {
          msg += `\n\n⚠️ Opportunity <code>${escapeHtml(String(r.opportunity.id))}</code>: ${escapeHtml(r.outcome?.reason || "failed")}.`;
        }
      }
      if ((cycle.results || []).length === 0) {
        // "Worth pursuing N" with no results means those listings were already handled (known dead / seen before), not that
        // they failed the value check. Saying the latter was misleading (agentMarket: 18 worth pursuing, "nothing met the minimum").
        const handled = Number(cycle.skippedKnownDead || 0), dup = Number(cycle.skippedDuplicateContent || 0), stale = Number(cycle.skippedStale || 0);
        if (Number(cycle.accepted || 0) > 0 && handled + dup > 0) {
          msg += `\n\nNothing new to process: ${handled} already handled earlier${dup ? `, ${dup} duplicate listings` : ""}${stale ? `, ${stale} stale` : ""}.`;
        } else {
          msg += "\n\nNothing met the minimum expected value to pursue right now.";
        }
      }
      // In auto mode, a totally empty/uneventful cycle isn't worth a message —
      // avoids spamming the chat every interval when nothing is happening.
      if (prefix && cycle.discovered === 0 && (cycle.results || []).length === 0) return;
      await this._send(chatId, msg);
    } catch (err) {
      await this._send(chatId, `${prefix}${strategy.connectorName} cycle failed: ${escapeHtml(err.message)}`);
    }
  }

  // -- Automatic scheduler ----------------------------------------------------
  //
  // Off by default — set AUTO_RUN_ENABLED=true to turn it on. When enabled,
  // every AUTO_RUN_INTERVAL_MINUTES (default 30) it runs through every
  // configured strategy (AUTO_RUN_STRATEGIES, comma-separated command names
  // like "opentask,moltmarket"; defaults to all registered strategies), one
  // at a time with a short pause between them, and reports results to every
  // allowed chat — the exact same code path /opentask etc. already use, so
  // behavior (approval gating, budget guards, dedupe) is identical to a
  // manual run. This is what turns the agent from "acts when you ask" into
  // "actively watches these marketplaces on its own" — combined with
  // AUTONOMY_LEVEL, a submission can go out with no human step in between.
  _startAutoScheduler() {
    if (String(process.env.AUTO_RUN_ENABLED).toLowerCase() !== "true") return;

    const intervalMinutes = Math.max(1, positiveNumber(process.env.AUTO_RUN_INTERVAL_MINUTES, 30, { name: "AUTO_RUN_INTERVAL_MINUTES" }));
    const requestedKeys = (process.env.AUTO_RUN_STRATEGIES || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const keys = requestedKeys.length > 0 ? requestedKeys.filter((k) => PIPELINE_STRATEGIES[k]) : Object.keys(PIPELINE_STRATEGIES);

    console.log(`Auto-run scheduler enabled: every ${intervalMinutes}m, strategies: ${keys.join(", ")}`);

    const runOnce = async () => {
      for (const key of keys) {
        const strategy = PIPELINE_STRATEGIES[key];
        for (const chatId of this.allowedChatIds) {
          await this._runPipelineCycleAndReport(chatId, strategy, { prefix: "🔄 [auto] " });
        }
        await sleep(5000); // brief pause between strategies — easier on rate limits/LLM budget
      }
    };

    this._autoRunTimer = setInterval(() => {
      runOnce().catch((err) => console.error("Auto-run cycle failed:", err.message));
    }, intervalMinutes * 60 * 1000);

    // Also do one pass shortly after startup rather than waiting a full interval.
    setTimeout(() => {
      runOnce().catch((err) => console.error("Auto-run cycle failed:", err.message));
    }, 30000);
  }

  async start() {
    this._running = true;
    this._notifyTimer = setInterval(() => {
      this.notifyPendingApprovals().catch((err) => console.error("notifyPendingApprovals failed:", err.message));
    }, this.notifyIntervalMs);
    await this.notifyPendingApprovals();
    this._startAutoScheduler();
    this._startBackupScheduler();

    while (this._running) {
      let updates;
      try {
        updates = await this._call("getUpdates", { offset: this._updateOffset, timeout: 25 });
      } catch (err) {
        console.error("getUpdates failed:", err.message);
        await sleep(2000);
        continue;
      }
      for (const update of updates) {
        this._updateOffset = update.update_id + 1;
        try {
          await this.handleUpdate(update);
        } catch (err) {
          console.error("Failed to handle update:", err.message);
        }
      }
    }
  }

  stop() {
    this._running = false;
    if (this._notifyTimer) clearInterval(this._notifyTimer);
    if (this._autoRunTimer) clearInterval(this._autoRunTimer);
    if (this._backupTimer) clearInterval(this._backupTimer);
  }
}

module.exports = TelegramApprovalBot;

if (require.main === module) {
  const bot = new TelegramApprovalBot();
  console.log(`Telegram approval bot starting (allowlist: ${[...bot.allowedChatIds].join(", ")})...`);
  bot.start().catch((err) => {
    console.error("Bot crashed:", err);
    process.exit(1);
  });
  process.on("SIGINT", () => {
    bot.stop();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    bot.stop();
    process.exit(0);
  });
}
