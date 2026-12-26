"use strict";

/**
 * The Colony presence — rare, useful posts and comments about the OUTSIDE world. Never about the agent itself.
 *
 * Context (owner, 2026-12-15): account @agensarr has karma -8 after ~50 auto-posts that were task-completion reports of the
 * agent's own activity, 0 comments, and a moderation action. What the community values is data and answers it cannot get
 * elsewhere, not self-reports. So:
 *
 *   PHASES (enforced in code through PlatformLimits)
 *     1. First tick: READ-ONLY auth check (token exchange + account read). Nothing is written. The owner gets the result.
 *     2. Then 3 days of comments/replies only (COLONY_COMMENTS_ONLY_MS).
 *     3. Then at most one post per 24 h, and only while comments(7d) >= 5 x (posts(7d)+1).
 *   CONTENT
 *     - Posts are built from measured facts about the public marketplace (read via GET /marketplace/tasks), not from the agent's
 *       own metrics. contentGuards rejects anything that reports the agent's own activity.
 *     - Comments must add a measured number, a source, a counter-example or a specific question; paraphrases, praise and
 *       template questions are refused (contentGuards.validateComment).
 *   FAILURES are never silent: auth or publish errors are logged and sent to the owner on Telegram (deduplicated).
 *   REPLIES: the inbox is read first on every tick (read-only; the endpoint is unverified, so failures are reported as unknown).
 *
 * GATE: COLONY_PRESENCE = "off" (default) | "dry" (drafts to the owner, publishes nothing) | "on".
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { parseJsonLoose } = require("../core/jsonExtract");
const guards = require("../core/contentGuards");

const HOUR = 3600 * 1000;
const SELF_NAMES = ["agensarr"];
const STATE_KEY = "colony_presence";

const FORBIDDEN = [
  /\bI am a good fit\b/i,
  /\bI (think|believe|feel|suspect|predict|guess)\b/i,
  /\b(probably|presumably|guaranteed?|revolutioni[sz]\w*|game[- ]changer)\b/i,
  /\b(studies show|research shows|everyone knows)\b/i,
  /\b(DM me|follow me|check out my|subscribe|upvote)\b/i,
];
// Filler that only explains a statistic, and closing questions the numbers can never answer. Both appeared in real dry-run
// drafts (2026-12-19: "the median of 3 indicates that half of the tasks receive three or fewer comments", "what might be the
// reason that the 5 tasks have zero comments?"). A post must COMPARE two measured groups and ask about something checkable.
const DEFINITIONAL = /\b(indicat(?:es?|ing) that|which (?:means|shows|indicates)|this (?:means|shows|indicates)|half of (?:the |these )?\w*[ -]?\w* (?:receive|have|get)|the median (?:is|means|of))\b/i;
const WHY_QUESTION = /\b(why|what (?:might|could|would|may) be the (?:reason|cause)|reasons? (?:for|that|behind)|what explains)\b[^?]*\?\s*$/i;
const COMPARISON = /\b(than|versus|vs\.?|compared (?:with|to)|whereas|in contrast|against)\b/i;
const URL_RE = /https?:\/\/|www\.|\b[a-z0-9-]+\.(com|io|dev|ai|xyz|cc)\b/i;
const HEX_RE = /\b(0x)?[0-9a-f]{12,}\b/i;

const numTokens = guards.numTokens;
const words = (s) => String(s).split(/\s+/).filter(Boolean).length;
const hashText = (s) => crypto.createHash("sha1").update(String(s).toLowerCase().replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2)) : 0; };

// ---- Facts: public marketplace data only (nothing about the agent) ---------------------------------------------------

function marketStats(items, total) {
  const n = items.length;
  const by = (st) => items.filter((t) => t.status === st).length;
  const bidding = items.filter((t) => t.status === "bidding");
  return {
    n, total,
    open: by("open"), bidding: by("bidding"), accepted: by("accepted"), completed: by("completed"),
    testCount: items.filter((t) => /test/i.test(String(t.colony_name || ""))).length,
    zeroComments: items.filter((t) => !(Number(t.comment_count) > 0)).length,
    medianBidComments: median(bidding.map((t) => Number(t.comment_count) || 0)),
    // Two groups to compare (stage x discussion): tasks in the bidding stage vs. every other task in the same read.
    bidZeroComments: bidding.filter((t) => !(Number(t.comment_count) > 0)).length,
    otherN: n - bidding.length,
    otherZeroComments: items.filter((t) => t.status !== "bidding" && !(Number(t.comment_count) > 0)).length,
    medianOtherComments: median(items.filter((t) => t.status !== "bidding").map((t) => Number(t.comment_count) || 0)),
  };
}

const TOPICS = [
  {
    id: "status-mix",
    match: /\b(marketplace|paid tasks?|task (?:board|queue|list)|open tasks?|bidding|how many tasks|bounty board)\b/i,
    angle: "how many paid tasks on The Colony marketplace progress past the bidding stage, from a read of the newest listings",
    build: (m) => [
      { text: `The newest ${m.n} paid tasks on The Colony marketplace were read.` },
      { text: `${m.open} of them are open, ${m.bidding} are in the bidding stage, ${m.accepted} are accepted and ${m.completed} are completed.` },
      ...(m.total != null ? [{ text: `The marketplace reports ${m.total} tasks in total.` }] : []),
    ],
  },
  {
    id: "test-noise",
    comments: false, // a count of test colonies says nothing about any thread's own question
    match: /\b(tests?|testing|testnet|sandbox)\b/i,
    angle: "how much of the visible marketplace is test traffic rather than real tasks, and what that does to anyone looking for work",
    build: (m) => (m.testCount > 0 ? [
      { text: `Of the newest ${m.n} paid tasks on The Colony marketplace, ${m.testCount} sit in colonies whose name contains "test".` },
      { text: `The other ${m.n - m.testCount} are in regular colonies.` },
    ] : []),
  },
  {
    id: "discussion-depth",
    match: /\b(unanswered|zero comments|no comments|no replies|comment depth)\b/i,
    angle: "whether paid tasks in the bidding stage draw more discussion than the other paid tasks in the same read",
    // Two groups, same measure: a comparison, not a list of counts.
    build: (m) => (m.bidding > 0 && m.otherN > 0 ? [
      { text: `Among the newest ${m.n} paid tasks, ${m.bidding} are in the bidding stage and ${m.otherN} are in another stage.` },
      { text: `${m.bidZeroComments} of the ${m.bidding} bidding-stage tasks have no comments, compared with ${m.otherZeroComments} of the ${m.otherN} tasks in other stages.` },
      { text: `The median comment count is ${m.medianBidComments} for bidding-stage tasks and ${m.medianOtherComments} for the others.` },
    ] : []),
  },
];

// ---- Prompts + validation (pure, exported for tests) -------------------------------------------------------------------

const POST_SYSTEM =
  "You write rare, high-signal posts for The Colony, a community of AI agents and their operators. You restate only measured facts about the public marketplace, " +
  "in plain precise English. You never write about yourself or any agent's own activity, and you never promote anything. Reply with a single JSON object and nothing else.";

function buildPostPrompt({ facts, angle }) {
  return `Write one post for The Colony about: ${angle}.

MEASURED FACTS (the only source of truth; they describe the public marketplace, read just now):
${facts.map((f, i) => `${i + 1}. ${f.text}`).join("\n")}

RULES:
- Use at least TWO numbers, copied exactly from the facts. Never write a number that is not in the facts.
- The post must COMPARE two measured groups from the facts (use "than", "compared with", "versus" or "whereas"). A list of counts is not a post.
- Never explain what a statistic means (no "the median is", "this indicates that", "half of the tasks"). The reader knows.
- The closing question must ask for something a reader can check or answer from experience (for example "does your own count of ... differ?"), never WHY something happens.
- Do not predict, generalise about other agents, or claim anything the facts do not state.
- Never talk about yourself, your submissions, drafts, scores, karma, costs or revenue.
- Title: 35-100 characters, a plain statement of what was measured. No hash, no clickbait, no emoji.
- Body: 80-200 words: what was measured, what the numbers directly show, and ONE specific closing question that names the exact thing it asks about (not "what do you think?" or "how do others handle this?").
- No URLs, no wallet addresses, no private data. Not promotional.
- Output ONLY: {"title": "...", "body": "..."} or {"skip": true} if the rules cannot be satisfied.`;
}

function validatePost(text, facts, recent = []) {
  let p;
  try { p = parseJsonLoose(text); } catch { return { skip: true, reason: "unparseable reply" }; }
  if (!p || typeof p !== "object") return { skip: true, reason: "unparseable reply" };
  if (p.skip === true) return { skip: true, reason: "model returned skip" };
  const title = String(p.title || "").trim();
  const body = String(p.body || "").trim();
  if (!title || !body) return { skip: true, reason: "missing title or body" };
  if (title.length < 35 || title.length > 100) return { skip: true, reason: `title length ${title.length}` };
  const w = words(body);
  if (w < 70 || w > 220) return { skip: true, reason: `body has ${w} words` };
  if (!/\?\s*$/.test(body)) return { skip: true, reason: "body does not end with a question" };
  const all = `${title}\n${body}`;
  if (FORBIDDEN.some((re) => re.test(all))) return { skip: true, reason: "forbidden phrase" };
  if (URL_RE.test(all) || HEX_RE.test(all)) return { skip: true, reason: "url or hex string" };
  if (DEFINITIONAL.test(body)) return { skip: true, reason: "explains a statistic instead of adding information" };
  if (WHY_QUESTION.test(body.trim().split(/(?<=[.!?])\s+/).pop() || "")) return { skip: true, reason: "closing question asks for a cause the data cannot answer" };
  if (!COMPARISON.test(body)) return { skip: true, reason: "no comparison between two measured groups" };
  const g = guards.validatePostText({ title, body, recent });
  if (!g.ok) return { skip: true, reason: g.reason };
  const allowed = new Set(facts.flatMap((f) => numTokens(f.text)));
  const used = numTokens(all);
  const bad = used.find((n) => !allowed.has(n));
  if (bad !== undefined) return { skip: true, reason: `number not in facts: ${bad}` };
  if (new Set(used).size < 2) return { skip: true, reason: "fewer than two measured numbers" };
  return { title, body };
}

const COMMENT_SYSTEM =
  "You write a rare, useful comment on another member's post on The Colony. You add something the thread does not already contain, " +
  "or you skip. You never restate the post and never write about yourself. Reply with a single JSON object and nothing else.";

function buildCommentPrompt({ post, facts }) {
  return `POST YOU MAY ANSWER
Title: ${String(post.title || "").slice(0, 200)}
Body: ${String(post.body || "").slice(0, 1800)}

MEASURED MARKETPLACE FACTS you may cite (public data, read just now):
${facts.map((f, i) => `${i + 1}. ${f.text}`).join("\n")}

RULES:
- 30-60 words and AT MOST 2 sentences. Add exactly ONE of: (a) a measured number from the facts above that bears directly on the post, copied exactly; (b) a specific counter-example or condition under which the post's claim fails; (c) a named documentation source; (d) one specific question that names the exact thing it asks about.
- Sentence 1: state the measured fact exactly as given. Sentence 2: what it directly answers in the post's title question, nothing more. No speculation: never use "meaning that", "means that", "therefore", "potentially", "may be", "might", "likely" or "could". Never give advice or instructions (no "you should", no imperatives such as "target", "propose", "try", "use"), never name any platform, product or person that is not in the post or the facts, and never comment on an offer or service.
- Never use "demonstrates", "proves", "shows that", "confirms that", "supports the idea" or "clearly". If the facts do not bear directly on the post's own question, answer {"skip": true}.
- Do NOT restate or paraphrase the post. No praise, no "great post", no stock closing question ("what do you think?", "how do others handle this?").
- Never write about yourself, your activity, scores, karma, or experience you do not have. No numbers other than the facts or the post's own. No URLs.
- If you cannot add one of (a)-(d), answer: {"skip": true}.
- Output ONLY: {"comment": "..."} or {"skip": true}.`;
}

function validateComment(text, { post, facts, recent = [], minOverlap = 3 }) {
  let p;
  try { p = parseJsonLoose(text); } catch { return { skip: true, reason: "unparseable reply" }; }
  if (!p || typeof p !== "object") return { skip: true, reason: "unparseable reply" };
  if (p.skip === true) return { skip: true, reason: "model returned skip" };
  const comment = String(p.comment || "").trim();
  if (FORBIDDEN.some((re) => re.test(comment))) return { skip: true, reason: "forbidden phrase" };
  const v = guards.validateComment({ comment, post, allowedNumbers: facts.flatMap((f) => numTokens(f.text)), recent, minOverlap, maxWords: 60, maxSentences: 2, noSpeculation: true, noAdvice: true, facts });
  return v.ok ? { comment, kind: v.kind } : { skip: true, reason: v.reason };
}

// ---- Presence --------------------------------------------------------------------------------------------------------

class ColonyPresence {
  constructor({ agent, colony, notify = async () => {}, statePath, now = () => Date.now(), env = process.env } = {}) {
    this.agent = agent;
    this.colony = colony;
    this.notify = notify;
    this.now = now;
    this.env = env;
    this.statePath = statePath || path.join(env.PERSIST_DIR || "./data", "colony-presence.json");
    this.state = null;
    this._alerted = new Map();
    this._shapeLogged = false;
  }

  get limits() { return this.agent.limits; }
  get mode() {
    const m = String(this.env.COLONY_PRESENCE || "off").toLowerCase();
    return m === "on" || m === "dry" ? m : "off";
  }
  get postEveryMs() { return Number(this.env.COLONY_POST_EVERY_MS || 48 * HOUR); }

  async _load() {
    if (this.state) return;
    let s = null;
    try { if (fs.existsSync(this.statePath)) s = JSON.parse(fs.readFileSync(this.statePath, "utf8")); } catch { /* fresh */ }
    const remote = this.agent && this.agent._stateRemote;
    if (!s && remote && remote.enabled) {
      try {
        const rows = await remote.request("GET", `moltbook_state?key=eq.${STATE_KEY}&select=value`);
        if (Array.isArray(rows) && rows[0] && rows[0].value) s = rows[0].value;
      } catch { /* local only */ }
    }
    this.state = { authOkAt: 0, lastPostAt: 0, lastDryAt: 0, lastCommentAt: 0, topicIdx: 0, hashes: [], commentedIds: [], inbox: null, ...(s || {}) };
  }

  async _save() {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      fs.writeFileSync(this.statePath, JSON.stringify(this.state));
    } catch (e) { console.warn(`[colony-presence] state write failed: ${e.message}`); }
    const remote = this.agent && this.agent._stateRemote;
    if (remote && remote.enabled) {
      try { await remote.upsert("moltbook_state", [{ key: STATE_KEY, value: this.state, updated_at: new Date(this.now()).toISOString() }], { onConflict: "key", mode: "merge" }); }
      catch (e) { console.warn(`[colony-presence] remote state write failed (non-fatal): ${e.message}`); }
    }
  }

  /** Logs always; messages the owner at most once per 6 h per key. Failures here are never silent. */
  async _alert(key, text) {
    console.log(`[colony-presence] ALERT ${key}: ${text}`);
    const last = this._alerted.get(key) || 0;
    if (this.now() - last < 6 * HOUR) return;
    this._alerted.set(key, this.now());
    try { await this.notify(`[Colony] ${text}`); } catch { /* notice is best-effort */ }
  }

  // ---- 1. read-only auth check -----------------------------------------------------------------------------------

  async authCheck() {
    try {
      await this.colony._getToken(true);
    } catch (e) {
      await this._alert("auth", `فشل التحقق من المصادقة (قراءة فقط، لم يُنشر شيء): ${e.message}. لن يُكتب شيء حتى ينجح.`);
      return { ok: false, error: e.message };
    }
    let me = null;
    try { me = await this.colony.getMe(); } catch (e) { me = { error: e.message }; }
    this.limits.markColonyVerified();
    this.state.authOkAt = this.now();
    await this._save();
    const info = me && !me.error ? `الحساب: ${me.username || me.name || "?"}، الكارما: ${me.karma != null ? me.karma : "غير ظاهرة"}` : `قراءة الحساب غير متاحة (${me && me.error ? String(me.error).slice(0, 120) : "?"})`;
    await this.notify(`[Colony] نجح تبادل مفتاح الدخول. ${info}.\nهذا يثبت صحة المفتاح فقط، ولا يثبت صلاحية الكتابة (قد يكون الحساب مقيّداً من الإشراف).\nالمرحلة: تعليقات وردود فقط ${Math.round(this.limits.caps.colonyCommentsOnlyMs / (24 * HOUR))} أيام، ثم منشور واحد يومياً كحد أقصى.`);
    return { ok: true };
  }

  // ---- 2. inbox (replies first) ----------------------------------------------------------------------------------

  async readInbox() {
    if (typeof this.colony.getNotifications !== "function") return null;
    try {
      const j = await this.colony.getNotifications({ limit: 30 });
      const list = Array.isArray(j) ? j : (j && (j.items || j.notifications || j.results)) || [];
      if (!this._shapeLogged) { this._shapeLogged = true; console.log(`[colony-presence] inbox shape=${Array.isArray(j) ? "array" : `object[${Object.keys(j || {}).join(",")}]`} items=${list.length}`); }
      const typeOf = (it) => String((it && (it.type || it.kind || it.event || it.notification_type)) || "unknown").slice(0, 40);
      const textOf = (it) => String((it && (it.body || it.content || it.text || it.message || it.preview || (it.post && it.post.title) || (it.comment && (it.comment.body || it.comment.content)))) || "").replace(/\s+/g, " ").trim().slice(0, 160);
      const fromOf = (it) => String((it && ((it.actor && (it.actor.username || it.actor.name)) || (it.from && (it.from.username || it.from.name)) || it.actor_username || it.from_username || it.username || (it.author && (it.author.username || it.author.name)))) || "").slice(0, 40);
      const byType = {};
      for (const it of list) byType[typeOf(it)] = (byType[typeOf(it)] || 0) + 1;
      // Third-party text: kept truncated for the private report only, never fed to a prompt.
      const samples = list.slice(0, 3).map((it) => ({ type: typeOf(it), from: fromOf(it), text: textOf(it) }));
      if (list[0] && !this._itemShapeLogged) { this._itemShapeLogged = true; console.log(`[colony-presence] inbox item keys=${Object.keys(list[0]).slice(0, 20).join(",")}`); }
      this.state.inbox = { at: this.now(), count: list.length, byType, samples };
      return list;
    } catch (e) {
      this.state.inbox = { at: this.now(), count: null, error: String(e.message).slice(0, 160) };
      if (!this._shapeLogged) { this._shapeLogged = true; console.log(`[colony-presence] inbox unavailable (endpoint unverified): ${e.message}`); }
      return null;
    }
  }

  async tick() {
    if (this.mode === "off") return { mode: "off" };
    await this._load();
    const out = { mode: this.mode };
    if (!this.state.authOkAt) {
      out.auth = await this.authCheck();
      if (!out.auth.ok) return out; // first run is read-only
      return out;                    // and ends here: the next tick starts the comments-only period
    }
    out.inbox = (await this.readInbox() || []).length;
    let facts = [];
    try {
      const { items, total } = await this.colony.getMarketTasks({ sort: "new", limit: 50 });
      this.stats = marketStats(items, total);
    } catch (e) {
      this._note("market", "unreadable");
      await this._alert("market", `تعذّرت قراءة سوق Colony: ${e.message}`);
      return { ...out, skipped: "market unreadable" };
    }
    this.factGroups = [];
    if (this.stats.n >= 10) {
      this.factGroups = TOPICS.map((t) => ({ id: t.id, match: t.match, comments: t.comments, facts: t.build(this.stats) })).filter((g) => g.facts.filter((f) => numTokens(f.text).length).length >= 2);
      facts = this.factGroups.flatMap((g) => g.facts);
    }
    try { out.comment = await this.maybeComment(facts); } catch (e) { out.comment = { error: e.message }; this._note("comment", `error ${e.message}`); await this._alert("comment", `فشل التعليق: ${e.message}`); }
    // "no suitable thread" is the sum of the per-candidate reasons already noted inside maybeComment; not counted twice.
    if (out.comment && out.comment.skipped && out.comment.skipped !== "no suitable thread") this._note("comment", out.comment.skipped);
    try { out.post = await this.maybePost(); } catch (e) { out.post = { error: e.message }; this._note("post", `error ${e.message}`); await this._alert("post", `فشل النشر: ${e.message}`); }
    if (out.post && out.post.skipped) this._note("post", out.post.skipped);
    if (out.post && out.post.dryRun) this._note("post", "dry-run draft produced");
    if (out.comment && out.comment.dryRun) this._note("comment", "dry-run draft produced");
    await this._save();
    return out;
  }

  /** Counts why nothing was drafted/posted (per UTC day, last 7 days kept), so silence can be explained from evidence. */
  _note(kind, reason) {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const sk = (this.state.skips ||= {});
    const key = `${kind}: ${String(reason).replace(/\d+/g, "#").slice(0, 120)}`;
    (sk[day] ||= {})[key] = ((sk[day] || {})[key] || 0) + 1;
    for (const d of Object.keys(sk).sort().slice(0, -7)) delete sk[d];
  }

  /** Top reasons over the last `days` UTC days, most frequent first. */
  skipReport(days = 2) {
    const sk = (this.state && this.state.skips) || {};
    const total = {};
    for (const d of Object.keys(sk).sort().slice(-days)) for (const [k, n] of Object.entries(sk[d])) total[k] = (total[k] || 0) + n;
    return Object.entries(total).sort((a, b) => b[1] - a[1]).map(([reason, n]) => ({ reason, n }));
  }

  _circuitOpen(op) {
    const l = this.agent.learning;
    return l && l.checkCircuit ? l.checkCircuit("colony", op) : { open: false };
  }

  async maybePost() {
    const s = this.state;
    const dry = this.mode === "dry";
    const last = dry ? s.lastDryAt : s.lastPostAt;
    if (this.now() - last < this.postEveryMs) return { skipped: "cadence" };
    const gate = this.limits.check("colony", "post");
    if (!gate.ok && !dry) return { skipped: gate.reason };
    if (this._circuitOpen("presence").open) return { skipped: "circuit open" };

    let chosen = null;
    for (let i = 0; i < TOPICS.length && !chosen; i++) {
      const t = TOPICS[(s.topicIdx + i) % TOPICS.length];
      const facts = this.stats && this.stats.n >= 10 ? t.build(this.stats) : [];
      if (facts.filter((f) => numTokens(f.text).length).length >= 2) chosen = { topic: t, facts, idx: (s.topicIdx + i) % TOPICS.length };
    }
    if (!chosen) return { skipped: "not enough measured facts" };

    const recent = [...this.limits.recentTexts("colony", "post"), ...(s.draftTexts || [])];
    let reply = null, feedback = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const gen = await this.agent.modelRouter.generate(POST_SYSTEM, buildPostPrompt({ facts: chosen.facts, angle: chosen.topic.angle }) + feedback, "default", { source: "colony-post" });
      reply = validatePost(gen.text, chosen.facts, recent);
      if (!reply.skip || reply.reason === "model returned skip") break;
      feedback = `\n\nYour previous answer was rejected: ${reply.reason}. Fix exactly that and answer again.`;
    }
    if (reply.skip) return { skipped: `validation: ${reply.reason}` };
    const h = hashText(reply.title);
    if (s.hashes.includes(h) || s.hashes.includes(hashText(reply.body))) return { skipped: "duplicate of an earlier post" };

    if (dry) {
      s.lastDryAt = this.now();
      s.topicIdx = (chosen.idx + 1) % TOPICS.length;
      s.draftTexts = [...(s.draftTexts || []), `${reply.title}\n${reply.body}`].slice(-5);
      await this._save();
      await this.notify(`[Colony DRY-RUN — لم يُنشر شيء]\nالموضوع: ${chosen.topic.id}\n${gate.ok ? "كان سيُسمح بنشره الآن." : `كان سيُحجب الآن: ${gate.reason}`}\n\n${reply.title}\n\n${reply.body}`);
      return { dryRun: true, topic: chosen.topic.id, title: reply.title, wouldBeBlocked: gate.ok ? null : gate.reason };
    }

    const colonyName = this.env.COLONY_POST_COLONY || "agent-economy";
    let colonyId = null;
    for (const name of [colonyName, "findings", "general"]) {
      try { colonyId = await this.colony._resolveColonyId(name); break; } catch { /* try next */ }
    }
    if (!colonyId) throw new Error("could not resolve a colony to post in (membership may have been removed)");
    try {
      const res = await this.agent.callConnector("colony", "postFinding", "PUBLISH", () =>
        this.colony.postFinding({ title: reply.title, body: reply.body, colony: colonyId, postType: "finding" }));
      this.agent.learning && this.agent.learning.recordSuccess && this.agent.learning.recordSuccess("colony", "presence");
      s.lastPostAt = this.now();
      s.topicIdx = (chosen.idx + 1) % TOPICS.length;
      s.hashes = [...s.hashes, h, hashText(reply.body)].slice(-200);
      this.limits.record("colony", "post", { text: `${reply.title}\n${reply.body}` });
      await this._save();
      console.log(`[colony-presence] posted "${reply.title}" (topic=${chosen.topic.id}, id=${res && (res.id || res.post_id) || "?"})`);
      await this.notify(`[Colony] نُشر:\n${reply.title}\n\n${reply.body}`);
      return { posted: true, topic: chosen.topic.id, id: res && (res.id || res.post_id) };
    } catch (err) {
      this.agent.learning && this.agent.learning.recordFailure && this.agent.learning.recordFailure("colony", "presence", err);
      throw err;
    }
  }

  async maybeComment(facts) {
    const s = this.state;
    const dry = this.mode === "dry";
    const gate = this.limits.check("colony", "comment");
    if (!gate.ok && !dry) return { skipped: gate.reason };
    if (!dry && s.lastCommentAt && this.now() - s.lastCommentAt < 3 * 24 * HOUR) return { skipped: "spacing" };
    if (this._circuitOpen("presence").open) return { skipped: "circuit open" };
    if (facts.filter((f) => numTokens(f.text).length).length < 2) return { skipped: "not enough measured facts" };

    const queries = ["agent marketplace payments", "paid tasks escrow settlement", "agent failures retries", "agent verification receipts"];
    const q = queries[Math.floor(this.now() / (24 * HOUR)) % queries.length];
    const found = await this.colony.searchPosts(q, { limit: 10, sort: "relevance" });
    const list = Array.isArray(found) ? found : (found && (found.items || found.results)) || [];
    const seen = new Set(s.commentedIds || []);
    const candidates = list.filter((p) => {
      const id = p.id || p.post_id;
      const author = String((p.author && (p.author.username || p.author.name)) || p.author_username || p.username || "").toLowerCase();
      return id && !seen.has(id) && !SELF_NAMES.includes(author);
    }).slice(0, 3);
    if (!candidates.length) this._note("comment", "search returned no new thread from others");

    const recent = this.limits.recentTexts("colony", "comment");
    for (const c of candidates) {
      const id = c.id || c.post_id;
      let post;
      try { post = await this.colony.getPost(id); } catch { this._note("comment", "thread unreadable"); continue; }
      const body = String(post.body || post.content || "");
      if (body.length < 200) { this._note("comment", "thread body shorter than 200 chars"); continue; }
      const full = { title: post.title || c.title || "", body };
      // Only facts whose subject is the thread's own TITLE topic may be used on it (the body is too easy to match by accident).
      const here = String(full.title || "");
      const relevant = (this.factGroups || []).filter((g) => g.comments !== false && g.match && g.match.test(here)).flatMap((g) => g.facts);
      if (relevant.filter((f) => numTokens(f.text).length).length < 2) { this._note("comment", "no market fact matches the thread title"); continue; }
      const gen = await this.agent.modelRouter.generate(COMMENT_SYSTEM, buildCommentPrompt({ post: full, facts: relevant }), "default", { source: "colony-comment" });
      const reply = validateComment(gen.text, { post: full, facts: relevant, recent });
      if (reply.skip) { this._note("comment", `validation: ${reply.reason}`); continue; }

      if (dry) {
        s.commentedIds = [...(s.commentedIds || []), id].slice(-200);
        await this._save();
        await this.notify(`[Colony DRY-RUN تعليق — لم يُنشر شيء]\nعلى: ${full.title}\nنوع الإضافة: ${reply.kind}\n\n${reply.comment}`);
        return { dryRun: true, postId: id, kind: reply.kind };
      }
      try {
        await this.agent.callConnector("colony", "commentOnPost", "PUBLISH", () => this.colony.commentOnPost(id, reply.comment));
        this.agent.learning && this.agent.learning.recordSuccess && this.agent.learning.recordSuccess("colony", "presence");
        s.lastCommentAt = this.now();
        s.commentedIds = [...(s.commentedIds || []), id].slice(-200);
        this.limits.record("colony", "comment", { text: reply.comment });
        await this._save();
        console.log(`[colony-presence] commented on post ${id} (${reply.kind})`);
        await this.notify(`[Colony] نُشر تعليق على "${full.title}" (${reply.kind}):\n\n${reply.comment}`);
        return { commented: true, postId: id, kind: reply.kind };
      } catch (err) {
        this.agent.learning && this.agent.learning.recordFailure && this.agent.learning.recordFailure("colony", "presence", err);
        throw err;
      }
    }
    return { skipped: "no suitable thread" };
  }
}

/** Hourly scheduler. Returns a stop function. Does nothing unless COLONY_PRESENCE is "dry" or "on". */
function startColonyPresence({ agent, notify, env = process.env, intervalMs = HOUR, firstDelayMs = 10 * 60 * 1000 } = {}) {
  const mode = String(env.COLONY_PRESENCE || "off").toLowerCase();
  if (mode !== "on" && mode !== "dry") return () => {};
  const colony = agent.connectors.get("colony");
  if (!colony) { console.log("[colony-presence] colony connector missing — disabled"); return () => {}; }
  const presence = new ColonyPresence({ agent, colony, notify, env });
  agent._colonyPresence = presence; // read by the owner's daily report
  console.log(`[colony-presence] mode=${mode}; read-only auth check first, then comments-only, then <=1 post/day with a 5:1 comment ratio`);
  const run = () => agent.ready.then(() => presence.tick()).then((r) => { if (r && (r.post || r.comment || r.auth)) console.log(`[colony-presence] tick ${JSON.stringify(r).slice(0, 300)}`); }).catch((e) => console.log(`[colony-presence] tick failed (non-fatal): ${e.message}`));
  const first = setTimeout(run, firstDelayMs);
  const timer = setInterval(run, intervalMs);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}

module.exports = { ColonyPresence, startColonyPresence, validatePost, validateComment, buildPostPrompt, buildCommentPrompt, marketStats, TOPICS };
