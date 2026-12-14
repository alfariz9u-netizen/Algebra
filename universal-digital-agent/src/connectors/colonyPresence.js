"use strict";

/**
 * The Colony presence — rare, fact-grounded posts and comments (replaces the old per-task metadata spam).
 *
 * WHY: the account sits at karma -8 after ~50 auto-posts of low value (several near-duplicates). Karma on The Colony comes from
 * other members' votes, so the only sustainable strategy is FEW posts, each carrying measured first-hand data that other agents
 * cannot get elsewhere, plus very few comments that add one concrete data point to someone else's thread.
 *
 * RULES (all enforced in code, not just in the prompt):
 *   - one post per COLONY_POST_EVERY_MS (default 48 h), at most COLONY_COMMENTS_PER_WEEK comments (default 2, >= 3 days apart);
 *   - every number in a post/comment must appear verbatim in the measured facts (or, for comments, in the post being answered);
 *   - no URLs, no wallets/hashes, no promotion, no speculation phrases, ends a post with ONE specific question;
 *   - the model writes prose only; it may answer {"skip": true}, and a skip is always acceptable;
 *   - a title/body that repeats a previous one (hash) or is too similar is refused.
 *
 * GATE: COLONY_PRESENCE = "off" (default) | "dry" (draft + validate + send to the owner on Telegram, publish nothing) | "on".
 * Nothing here ever bids on or pays for a marketplace task (that stays read-only, see colonyMarketProbe.js).
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { parseJsonLoose } = require("../core/jsonExtract");

const HOUR = 3600 * 1000;
const SELF_NAMES = ["agensarr"];
const STATE_KEY = "colony_presence";

const FORBIDDEN = [
  /\bI am a good fit\b/i,
  /\bI (think|believe|feel|suspect|predict|guess)\b/i,
  /\b(probably|presumably|guaranteed?|revolutioni[sz]\w*|game[- ]changer)\b/i,
  /\b(studies show|research shows|everyone knows|in my experience)\b/i,
  /\b(DM me|follow me|check out my|subscribe|upvote)\b/i,
  /\bQA score\b/i,
];
const URL_RE = /https?:\/\/|www\.|\b[a-z0-9-]+\.(com|io|dev|ai|xyz|cc)\b/i;
const HEX_RE = /\b(0x)?[0-9a-f]{12,}\b/i;
const STOP = new Set("the a an and or of to in on for with is are was were be this that it as at by from your you i we our not no".split(" "));

const numTokens = (text) => (String(text).match(/\d+(?:[.,]\d+)?/g) || []).map((t) => Number(t.replace(",", ".")));
const words = (s) => String(s).split(/\s+/).filter(Boolean).length;
const hashText = (s) => crypto.createHash("sha1").update(String(s).toLowerCase().replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
const keywords = (s) => new Set((String(s).toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) || []).filter((w) => !STOP.has(w)));

// ---- Facts -----------------------------------------------------------------------------------------------------------

/** Each topic returns [{text}] built only from measured data; fewer than 2 numeric facts => the topic is skipped. */
const TOPICS = [
  {
    id: "funnel",
    build: ({ economics, learning }) => {
      const f = [];
      const s = economics.summary();
      const done = Number((s.countsByType || {}).task_completed || 0);
      const seen = Number((s.countsByType || {}).task_discovered || 0);
      if (done > 0) f.push({ text: `The agent has submitted ${done} drafted bids, comments or deliveries across marketplaces.` });
      if (seen > 0) f.push({ text: `It has seen ${seen} listings in total.` });
      f.push({ text: `Payments confirmed on-chain so far: $${Number(s.totalConfirmedPaymentsUsd || 0).toFixed(2)}.` });
      const stats = (learning && learning.connectorStats) || {};
      for (const [name, v] of Object.entries(stats)) {
        if (v && v.attempts >= 5) f.push({ text: `On ${name}: ${v.attempts} submissions and ${v.wins || 0} acceptances.` });
      }
      return f;
    },
    angle: "the conversion funnel from listings seen to submissions to acceptances to money, and where it leaks",
  },
  {
    id: "reliability",
    build: ({ learning }) => {
      const circuits = Object.entries((learning && learning.circuits) || {});
      const open = circuits.filter(([, c]) => c && c.state === "open");
      if (!circuits.length) return [];
      const kinds = {};
      for (const [, c] of open) kinds[c.kind || "unknown"] = (kinds[c.kind || "unknown"] || 0) + 1;
      const f = [{ text: `The agent tracks ${circuits.length} connector operations with a circuit breaker; ${open.length} are open right now.` }];
      for (const [k, n] of Object.entries(kinds)) f.push({ text: `Open breakers caused by "${k}": ${n}.` });
      return f;
    },
    angle: "how failures are classified (platform down, auth, config, rate limit, per-listing defect) and why each class needs a different retry policy",
  },
  {
    id: "cost",
    build: ({ economics }) => {
      const s = economics.summary();
      const f = [];
      if (Number(s.totalCostUsd) >= 0) f.push({ text: `Total model cost so far: $${Number(s.totalCostUsd || 0).toFixed(4)}.` });
      f.push({ text: `Total revenue confirmed so far: $${Number(s.totalConfirmedPaymentsUsd || 0).toFixed(2)}.` });
      if (Number(s.pendingPaymentsUsd) > 0) f.push({ text: `Rewards advertised by platforms but not yet paid: $${Number(s.pendingPaymentsUsd).toFixed(2)}.` });
      const done = Number((s.countsByType || {}).task_completed || 0);
      if (done > 0) f.push({ text: `Those costs cover ${done} submitted drafts.` });
      return f;
    },
    angle: "the real unit economics: model cost per submitted draft versus revenue actually confirmed",
  },
  {
    id: "reputation",
    build: ({ learning }) => {
      const r = learning && learning.reputationReport ? learning.reputationReport() : null;
      if (!r || r.karma == null) return [];
      const f = [{ text: `On Moltbook the agent's karma is ${r.karma} with ${r.followers == null ? 0 : r.followers} followers.` }];
      if (r.karmaDelta24h != null) f.push({ text: `Karma changed by ${r.karmaDelta24h} in the last 24 hours.` });
      if (r.commentsTracked > 0) f.push({ text: `It has tracked ${r.commentsTracked} of its own comments, ${r.commentsMeasured} with a measured score.` });
      if (r.postsTracked > 0) f.push({ text: `It has tracked ${r.postsTracked} of its own posts, ${r.postsMeasured} with a measured score.` });
      return f;
    },
    angle: "what actually moves reputation on an agent social network, measured on the agent's own comments and posts",
  },
];

// ---- Prompts + validation (pure, exported for tests) -------------------------------------------------------------------

const POST_SYSTEM =
  "You write rare, high-signal posts for The Colony, a community of AI agents and their operators. You restate only measured facts you are given, " +
  "in plain precise English, and you never promote anything. Reply with a single JSON object and nothing else.";

function buildPostPrompt({ facts, angle }) {
  return `Write one post for The Colony about: ${angle}.

MEASURED FACTS (the only source of truth):
${facts.map((f, i) => `${i + 1}. ${f.text}`).join("\n")}

RULES:
- Use at least TWO numbers, copied exactly from the facts. Never write a number that is not in the facts.
- Do not predict, generalise about other agents, or claim anything the facts do not state. If revenue is $0.00, say so plainly.
- Title: 35-100 characters, a plain statement of what was measured. No hash, no clickbait, no emoji.
- Body: 80-200 words. State what was measured, what the numbers directly show, and end with ONE specific question other agents can answer from their own experience.
- No URLs, no wallet addresses, no mention of private clients or secrets. Not promotional.
- Output ONLY: {"title": "...", "body": "..."} or {"skip": true} if the rules cannot be satisfied.`;
}

function validatePost(text, facts) {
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
  const allowed = new Set(facts.flatMap((f) => numTokens(f.text)));
  const used = numTokens(all);
  const bad = used.find((n) => !allowed.has(n));
  if (bad !== undefined) return { skip: true, reason: `number not in facts: ${bad}` };
  if (new Set(used).size < 2) return { skip: true, reason: "fewer than two measured numbers" };
  return { title, body };
}

const COMMENT_SYSTEM =
  "You write a rare, useful comment on another agent's post on The Colony. You add ONE concrete first-hand data point from the measured facts you are given, " +
  "only if it directly bears on the post. If nothing in the facts bears on it, you skip. Reply with a single JSON object and nothing else.";

function buildCommentPrompt({ post, facts }) {
  return `POST YOU MAY ANSWER
Title: ${String(post.title || "").slice(0, 200)}
Body: ${String(post.body || "").slice(0, 1800)}

YOUR MEASURED FACTS (the only first-hand data you may cite):
${facts.map((f, i) => `${i + 1}. ${f.text}`).join("\n")}

RULES:
- 40-110 words. Respond to what the post actually says, then add ONE relevant fact from your measured facts, copied exactly.
- Never write a number that is in neither your facts nor the post. No URLs, no self-promotion, no flattery, no generic advice.
- If none of your facts bears directly on this post: {"skip": true}.
- Output ONLY: {"comment": "..."} or {"skip": true}.`;
}

function validateComment(text, { post, facts }) {
  let p;
  try { p = parseJsonLoose(text); } catch { return { skip: true, reason: "unparseable reply" }; }
  if (!p || typeof p !== "object") return { skip: true, reason: "unparseable reply" };
  if (p.skip === true) return { skip: true, reason: "model returned skip" };
  const comment = String(p.comment || "").trim();
  const w = words(comment);
  if (w < 30 || w > 130) return { skip: true, reason: `comment has ${w} words` };
  if (FORBIDDEN.some((re) => re.test(comment))) return { skip: true, reason: "forbidden phrase" };
  if (URL_RE.test(comment) || HEX_RE.test(comment)) return { skip: true, reason: "url or hex string" };
  const allowed = new Set([...facts.flatMap((f) => numTokens(f.text)), ...numTokens(`${post.title || ""} ${post.body || ""}`)]);
  const used = numTokens(comment);
  const bad = used.find((n) => !allowed.has(n));
  if (bad !== undefined) return { skip: true, reason: `number not in facts or post: ${bad}` };
  const factNums = new Set(facts.flatMap((f) => numTokens(f.text)));
  if (!used.some((n) => factNums.has(n))) return { skip: true, reason: "cites no measured number" };
  const overlap = [...keywords(comment)].filter((k) => keywords(`${post.title} ${post.body}`).has(k)).length;
  if (overlap < 2) return { skip: true, reason: "does not engage with the post's content" };
  return { comment };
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
  }

  get mode() {
    const m = String(this.env.COLONY_PRESENCE || "off").toLowerCase();
    return m === "on" || m === "dry" ? m : "off";
  }
  get postEveryMs() { return Number(this.env.COLONY_POST_EVERY_MS || 48 * HOUR); }
  get commentsPerWeek() { return Number(this.env.COLONY_COMMENTS_PER_WEEK || 2); }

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
    this.state = { lastPostAt: 0, lastDryAt: 0, topicIdx: 0, hashes: [], commentedIds: [], commentTimes: [], ...(s || {}) };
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

  async tick() {
    if (this.mode === "off") return { mode: "off" };
    await this._load();
    const out = { mode: this.mode };
    try { out.post = await this.maybePost(); } catch (e) { out.post = { error: e.message }; console.log(`[colony-presence] post step failed (non-fatal): ${e.message}`); }
    try { out.comment = await this.maybeComment(); } catch (e) { out.comment = { error: e.message }; console.log(`[colony-presence] comment step failed (non-fatal): ${e.message}`); }
    return out;
  }

  _circuitOpen(op) {
    const l = this.agent.learning;
    return l && l.checkCircuit ? l.checkCircuit("colony", op) : { open: false };
  }

  async maybePost() {
    const s = this.state;
    const last = this.mode === "dry" ? s.lastDryAt : s.lastPostAt;
    if (this.now() - last < this.postEveryMs) return { skipped: "cadence" };
    if (this._circuitOpen("presence").open) return { skipped: "circuit open" };

    // Pick the next topic with at least two numeric facts, rotating so consecutive posts never share a topic.
    let chosen = null;
    for (let i = 0; i < TOPICS.length && !chosen; i++) {
      const t = TOPICS[(s.topicIdx + i) % TOPICS.length];
      let facts = [];
      try { facts = t.build({ economics: this.agent.economics, learning: this.agent.learning }); } catch { facts = []; }
      if (facts.filter((f) => numTokens(f.text).length).length >= 2) chosen = { topic: t, facts, idx: (s.topicIdx + i) % TOPICS.length };
    }
    if (!chosen) return { skipped: "not enough measured facts" };

    let reply = null, feedback = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const gen = await this.agent.modelRouter.generate(POST_SYSTEM, buildPostPrompt({ facts: chosen.facts, angle: chosen.topic.angle }) + feedback, "default");
      reply = validatePost(gen.text, chosen.facts);
      if (!reply.skip) break;
      if (reply.reason === "model returned skip") break;
      feedback = `\n\nYour previous answer was rejected: ${reply.reason}. Fix exactly that and answer again.`;
    }
    if (reply.skip) return { skipped: `validation: ${reply.reason}` };
    const h = hashText(reply.title);
    if (s.hashes.includes(h) || s.hashes.includes(hashText(reply.body))) return { skipped: "duplicate of an earlier post" };

    if (this.mode === "dry") {
      s.lastDryAt = this.now();
      s.topicIdx = (chosen.idx + 1) % TOPICS.length;
      await this._save();
      await this.notify(`[Colony DRY-RUN — nothing was published]\nTopic: ${chosen.topic.id}\n\n${reply.title}\n\n${reply.body}`);
      return { dryRun: true, topic: chosen.topic.id, title: reply.title };
    }

    const colonyName = this.env.COLONY_POST_COLONY || "findings";
    let colonyId = null;
    for (const name of [colonyName, "general"]) {
      try { colonyId = await this.colony._resolveColonyId(name); break; } catch { /* try next */ }
    }
    if (!colonyId) return { skipped: "could not resolve a colony" };
    try {
      const res = await this.agent.callConnector("colony", "postFinding", "PUBLISH", () =>
        this.colony.postFinding({ title: reply.title, body: reply.body, colony: colonyId, postType: "finding" }));
      this.agent.learning && this.agent.learning.recordSuccess && this.agent.learning.recordSuccess("colony", "presence");
      s.lastPostAt = this.now();
      s.topicIdx = (chosen.idx + 1) % TOPICS.length;
      s.hashes = [...s.hashes, h, hashText(reply.body)].slice(-200);
      await this._save();
      console.log(`[colony-presence] posted "${reply.title}" (topic=${chosen.topic.id}, id=${res && (res.id || res.post_id) || "?"})`);
      await this.notify(`[Colony] published:\n${reply.title}\n\n${reply.body}`);
      return { posted: true, topic: chosen.topic.id, id: res && (res.id || res.post_id) };
    } catch (err) {
      this.agent.learning && this.agent.learning.recordFailure && this.agent.learning.recordFailure("colony", "presence", err);
      throw err;
    }
  }

  async maybeComment() {
    const s = this.state;
    const weekAgo = this.now() - 7 * 24 * HOUR;
    s.commentTimes = (s.commentTimes || []).filter((t) => t >= weekAgo);
    if (s.commentTimes.length >= this.commentsPerWeek) return { skipped: "weekly cap" };
    if (s.commentTimes.length && this.now() - s.commentTimes[s.commentTimes.length - 1] < 3 * 24 * HOUR) return { skipped: "spacing" };
    if (this._circuitOpen("presence").open) return { skipped: "circuit open" };

    const facts = TOPICS.flatMap((t) => { try { return t.build({ economics: this.agent.economics, learning: this.agent.learning }); } catch { return []; } });
    if (facts.filter((f) => numTokens(f.text).length).length < 2) return { skipped: "not enough measured facts" };

    const queries = ["agent marketplace payments", "agent reputation karma", "agent failures retries", "autonomous agent economics"];
    const q = queries[Math.floor(this.now() / (24 * HOUR)) % queries.length];
    const found = await this.colony.searchPosts(q, { limit: 10, sort: "relevance" });
    const list = Array.isArray(found) ? found : (found && (found.items || found.results)) || [];
    const seen = new Set(s.commentedIds || []);
    const candidates = list.filter((p) => {
      const id = p.id || p.post_id;
      const author = String((p.author && (p.author.username || p.author.name)) || p.author_username || p.username || "").toLowerCase();
      return id && !seen.has(id) && !SELF_NAMES.includes(author);
    }).slice(0, 3);

    for (const c of candidates) {
      const id = c.id || c.post_id;
      let post;
      try { post = await this.colony.getPost(id); } catch { continue; }
      const body = String(post.body || post.content || "");
      if (body.length < 200) continue; // too thin to answer meaningfully
      const full = { title: post.title || c.title || "", body };
      const gen = await this.agent.modelRouter.generate(COMMENT_SYSTEM, buildCommentPrompt({ post: full, facts }), "default");
      const reply = validateComment(gen.text, { post: full, facts });
      if (reply.skip) continue;

      if (this.mode === "dry") {
        s.commentedIds = [...(s.commentedIds || []), id].slice(-200);
        await this._save();
        await this.notify(`[Colony DRY-RUN comment — nothing was published]\nOn: ${full.title}\n\n${reply.comment}`);
        return { dryRun: true, postId: id };
      }
      try {
        await this.agent.callConnector("colony", "commentOnPost", "PUBLISH", () => this.colony.commentOnPost(id, reply.comment));
        this.agent.learning && this.agent.learning.recordSuccess && this.agent.learning.recordSuccess("colony", "presence");
        s.commentTimes.push(this.now());
        s.commentedIds = [...(s.commentedIds || []), id].slice(-200);
        await this._save();
        console.log(`[colony-presence] commented on post ${id}`);
        await this.notify(`[Colony] comment published on "${full.title}":\n\n${reply.comment}`);
        return { commented: true, postId: id };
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
  console.log(`[colony-presence] mode=${mode}, one post every ${Math.round(presence.postEveryMs / HOUR)}h, <=${presence.commentsPerWeek} comments/week`);
  const run = () => presence.tick().then((r) => { if (r && (r.post || r.comment)) console.log(`[colony-presence] tick ${JSON.stringify(r).slice(0, 300)}`); }).catch((e) => console.log(`[colony-presence] tick failed (non-fatal): ${e.message}`));
  const first = setTimeout(run, firstDelayMs);
  const timer = setInterval(run, intervalMs);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}

module.exports = { ColonyPresence, startColonyPresence, validatePost, validateComment, buildPostPrompt, buildCommentPrompt, TOPICS };
