"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { JsonFileStore } = require("./persistence/fileStore");
const { SupabaseState, WriteBehindQueue } = require("./persistence/supabaseState");

// Rows of the Supabase `learning_state` table (key -> jsonb value).
const REMOTE_KEYS = ["circuits", "deadOpportunities", "connectorStats", "contentFingerprints", "lessons", "reputation"];

function freshState() { return { circuits: {}, deadOpportunities: {}, connectorStats: {}, contentFingerprints: {}, lessons: [], reputation: {} }; }

const MAX_FINGERPRINTS = Number(process.env.LEARNING_MAX_FINGERPRINTS || 5000);
const MAX_LOCAL_LESSONS = Number(process.env.LEARNING_MAX_LOCAL_LESSONS || 200);

/**
 * Order- and noise-insensitive fingerprint of a listing's text: the same job re-posted under a new id
 * (or with a different timestamp/number in the title) maps to the same value, so it is not drafted —
 * and paid for in tokens — a second time. Returns null for text too short to identify anything.
 */
function contentFingerprint(text) {
  const tokens = String(text || "").toLowerCase().replace(/[0-9]+/g, " ").split(/[^\p{L}]+/u).filter((w) => w.length > 2);
  if (tokens.length < 4) return null;
  const uniq = [...new Set(tokens)].sort();
  return require("node:crypto").createHash("sha1").update(uniq.join(" ")).digest("hex").slice(0, 20);
}

function classifyError(err) {
  const msg = String((err && err.message) || err || "");
  // The platform answered "this listing cannot be bid on" (production 2026-12-09: moltJobs 409 FORUM_REWARD_AUTOMATIC —
  // "This funded forum reward is automatic. Publish your contribution instead of bidding"). Retrying the SAME listing can
  // never succeed; before this rule it was classed "unknown", re-drafted (one paid model call) and re-bid 15 times, and it
  // kept re-opening the whole connector's circuit.
  if (/FORUM_REWARD_AUTOMATIC|reward is automatic|instead of bidding/i.test(msg)) return { kind: "listing_defect", retryable: false, perListing: true };
  // moltJobs 409 WRONG_PARTICIPATION_MODE ("This job is a bounty. Just submit your result; the first valid submission wins"):
  // the listing takes no bids at all, so re-bidding it can never work. Per listing only — never a reason to open the circuit.
  if (/WRONG_PARTICIPATION_MODE|job is a bounty|participation mode/i.test(msg)) return { kind: "listing_defect", retryable: false, perListing: true };
  // GitHub 422 "interactions limited to collaborators": this repo will never take our comment (per listing; the strategy also remembers the repo).
  if (/\b422\b/.test(msg) && /(restricted|limited) to (prior )?collaborators|interactions? (are |is )?(restricted|limited)|collaborators? only/i.test(msg)) return { kind: "listing_defect", retryable: false, perListing: true };
  if (/CREDENTIAL_REQUIRED|NOT_SUPPORTED|NOT_CONNECTED|does not support/i.test(msg)) return { kind: "config", retryable: false, perListing: false };
  // The platform itself is gone / the runtime is missing a dependency: retrying every cycle can never work
  // until a human changes something, so treat it like a config problem (long backoff), NOT as a bad listing.
  // The platform's own hosting is gone (e.g. Vercel "deployment could not be found") or DNS fails: nothing we can
  // change, but it may come back by itself, so keep probing (short cap) instead of waiting a day.
  if (/DEPLOYMENT_NOT_FOUND|deployment (could )?not (be )?found|ENOTFOUND/i.test(msg)) return { kind: "platform_down", retryable: false, perListing: false };
  if (/not installed|pip install|ModuleNotFoundError|No module named|command not found/i.test(msg)) return { kind: "config", retryable: false, perListing: false };
  if (/\b401\b|unauthorized|\b403\b|forbidden|invalid[_ -]?api[_ -]?key/i.test(msg)) return { kind: "auth", retryable: false, perListing: false };
  if (/\b429\b|rate limit/i.test(msg)) return { kind: "rate_limit", retryable: true, perListing: false };
  if (/\b5\d\d\b|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network/i.test(msg)) return { kind: "transient", retryable: true, perListing: false };
  if (/no usable (budget|reward)|budget[=: ]*undefined|insufficient (listing )?data|\b404\b|not found/i.test(msg)) return { kind: "listing_defect", retryable: false, perListing: true };
  return { kind: "unknown", retryable: true, perListing: false };
}

const POLICY = {
  config: { threshold: 2, baseMs: 7200000, capMs: 86400000 },
  platform_down: { threshold: 2, baseMs: 1800000, capMs: 86400000 }, // 24h cap: openTask's deployment was deleted (48 failures in a week); one probe a day is enough
  auth: { threshold: 2, baseMs: 7200000, capMs: 86400000 },
  rate_limit: { threshold: 3, baseMs: 120000, capMs: 1800000 },
  transient: { threshold: 3, baseMs: 300000, capMs: 3600000 },
  unknown: { threshold: 3, baseMs: 600000, capMs: 7200000 },
};

function jaccard(a, b) {
  const sa = new Set(String(a).toLowerCase().split(/\s+/).filter(Boolean));
  const sb = new Set(String(b).toLowerCase().split(/\s+/).filter(Boolean));
  if (!sa.size && !sb.size) return 1;
  let i = 0; for (const w of sa) if (sb.has(w)) i++;
  return i / (sa.size + sb.size - i);
}

class LearningEngine {
  /**
   * STORAGE: circuits, deadOpportunities and connectorStats live in memory
   * (the cache every method reads) and in `persistDir/learning-state.json`
   * (the fallback). When SUPABASE_URL/SUPABASE_SERVICE_KEY are set they are
   * also written to the `learning_state` table (debounced, so a burst of
   * recordFailure/recordAttempt calls is one write), `await init()` loads
   * them after a redeploy wiped the disk, and _sync() re-pulls at most once
   * per LEARNING_REMOTE_TTL_MS so Supabase isn't queried on every call.
   * Conflict rule: the side with the newer timestamp wins (last writer wins).
   */
  constructor({ persistDir, encryptionKey, now = () => Date.now(), supabase } = {}) {
    this._remote = supabase || new SupabaseState();
    this._remoteEnabled = this._remote.enabled;
    this._queue = new WriteBehindQueue({ label: "learning", reconcile: () => this._pushNow() });
    const ttl = Number(process.env.LEARNING_REMOTE_TTL_MS ?? 30000);
    this._remoteTtlMs = Number.isFinite(ttl) && ttl >= 0 ? ttl : 30000;
    const debounce = Number(process.env.LEARNING_REMOTE_DEBOUNCE_MS ?? 500);
    this._debounceMs = Number.isFinite(debounce) && debounce >= 0 ? debounce : 500;
    this._lastRemotePull = 0;
    this._lastLocalWriteAt = 0;
    this._pushTimer = null;
    this._dirty = false;
    this._initPromise = null;
    this._store = persistDir ? new JsonFileStore(path.join(persistDir, "learning-state.json"), { encryptionKey }) : null;
    this._now = now;
    const s = this._store ? this._store.load(freshState()) : freshState();
    this.circuits = { ...(s.circuits || {}) };
    this.deadOpportunities = { ...(s.deadOpportunities || {}) };
    this.connectorStats = { ...(s.connectorStats || {}) };
    this.contentFingerprints = { ...(s.contentFingerprints || {}) };
    this.lessons = Array.isArray(s.lessons) ? [...s.lessons] : [];
    this.reputation = { ...(s.reputation || {}) };
  }
  // FIX (performance, optional): _sync() used to do a full file read +
  // JSON.parse (+ decrypt, when PERSIST_ENCRYPTION_KEY is set) on EVERY
  // call — and it's called from nearly every public method here
  // (recordFailure, recordAttempt, isOpportunityDead,
  // calibratedSuccessProbability, resetCircuit, ...), potentially many
  // times per 30-minute marketplace cycle across 9+ strategies. A
  // fs.statSync() first is dramatically cheaper than a full read+parse,
  // and lets every call skip the real work entirely when nothing has
  // changed on disk since the last sync — the common case within one
  // cycle, where most of these calls happen back-to-back with no write
  // in between. Falls back to the original always-reload behavior if
  // stat() fails for any reason other than the file not existing yet.
  _sync() {
    this._maybeRefreshRemote();
    if (!this._store) return;
    try {
      const mtimeMs = fs.statSync(this._store.filePath).mtimeMs;
      if (this._lastSyncedMtimeMs === mtimeMs) return; // unchanged — skip the real read
      this._lastSyncedMtimeMs = mtimeMs;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      // File doesn't exist yet — fall through to load(), which already
      // handles ENOENT by returning the default state.
    }
    const s = this._store.load(freshState());
    this.circuits = { ...(s.circuits || {}) };
    this.deadOpportunities = { ...(s.deadOpportunities || {}) };
    this.connectorStats = { ...(s.connectorStats || {}) };
    this.contentFingerprints = { ...(s.contentFingerprints || {}) };
    this.lessons = Array.isArray(s.lessons) ? [...s.lessons] : [];
    this.reputation = { ...(s.reputation || {}) };
  }
  _snapshot() {
    return { circuits: this.circuits, deadOpportunities: this.deadOpportunities, connectorStats: this.connectorStats, contentFingerprints: this.contentFingerprints, lessons: this.lessons, reputation: this.reputation };
  }
  _persist() {
    if (this._store) {
      this._store.save(this._snapshot());
      try {
        this._lastSyncedMtimeMs = fs.statSync(this._store.filePath).mtimeMs; // our own write is not a foreign change
      } catch { /* ignore */ }
    }
    this._lastLocalWriteAt = Date.now();
    this._scheduleRemotePush();
  }

  // ---- Supabase replication -------------------------------------------------

  /** Loads (and merges) Supabase's state into memory. Never rejects. */
  init() {
    if (!this._remoteEnabled) return Promise.resolve();
    if (!this._initPromise) this._initPromise = this._queue.push(() => this._pullAndMerge({ force: true })).then(() => undefined);
    return this._initPromise;
  }

  /** Writes any debounced local changes to Supabase now and waits for the queue (tests, shutdown). */
  async flush() {
    if (this._pushTimer) {
      clearTimeout(this._pushTimer);
      this._pushTimer = null;
      this._queuePush();
    }
    await this._queue.flush();
  }

  _scheduleRemotePush() {
    if (!this._remoteEnabled) return;
    this._dirty = true;
    if (this._pushTimer) return;
    this._pushTimer = setTimeout(() => {
      this._pushTimer = null;
      this._queuePush();
    }, this._debounceMs);
    if (this._pushTimer.unref) this._pushTimer.unref();
  }

  _queuePush() {
    this._queue.push(() => this._pushNow());
  }

  async _pushNow() {
    const stamp = new Date().toISOString();
    const rows = REMOTE_KEYS.map((key) => ({ key, value: JSON.parse(JSON.stringify(this[key])), updated_at: stamp }));
    this._dirty = false;
    try {
      await this._remote.upsert("learning_state", rows, { onConflict: "key", mode: "merge" });
    } catch (err) {
      this._dirty = true; // keep the "unsent changes" flag so a pull can't overwrite them
      throw err;
    }
  }

  _maybeRefreshRemote() {
    if (!this._remoteEnabled || Date.now() - this._lastRemotePull < this._remoteTtlMs) return;
    this._lastRemotePull = Date.now();
    this._queue.push(() => this._pullAndMerge({ force: false }));
  }

  async _pullAndMerge({ force }) {
    const rows = await this._remote.selectAll("learning_state", "select=*");
    this._lastRemotePull = Date.now();
    // Unsent local changes always win over a pull (otherwise our own debounced write would be undone).
    if (!force && (this._dirty || this._pushTimer)) return;
    const localTs = this._localTimestamp();
    let adopted = false;
    let needPush = false;
    for (const key of REMOTE_KEYS) {
      const row = rows.find((r) => r.key === key);
      if (!row) {
        if (Object.keys(this[key]).length > 0) needPush = true; // (arrays: length via keys too) // Supabase has none of this yet
        continue;
      }
      const remoteTs = new Date(row.updated_at).getTime() || 0;
      if (remoteTs >= localTs) {
        this[key] = Array.isArray(this[key]) ? (Array.isArray(row.value) ? row.value : []) : { ...(row.value || {}) };
        adopted = true;
      } else {
        needPush = true; // our copy is newer (e.g. recorded while Supabase was down)
      }
    }
    if (adopted && this._store) {
      this._store.save(this._snapshot());
      try {
        this._lastSyncedMtimeMs = fs.statSync(this._store.filePath).mtimeMs;
      } catch { /* ignore */ }
    }
    if (needPush) await this._pushNow();
  }

  /** When did this process's copy last change? Newer of the local file's mtime and our last in-memory write. */
  _localTimestamp() {
    let t = this._lastLocalWriteAt;
    if (this._store) {
      try {
        t = Math.max(t, fs.statSync(this._store.filePath).mtimeMs);
      } catch { /* no file yet */ }
    }
    return t;
  }

  checkCircuit(connector, operation) {
    this._sync();
    const k = `${connector}::${operation}`;
    const c = this.circuits[k];
    if (!c || c.state === "closed") return { open: false };
    const now = this._now();
    if (c.state === "open" && now < c.openUntil) return { open: true, reason: c.lastError, kind: c.kind, retryAfterMs: c.openUntil - now, failureStreak: c.failureStreak };
    c.state = "half_open"; this._persist();
    return { open: false, halfOpen: true };
  }

  recordSuccess(connector, operation) {
    this._sync();
    const k = `${connector}::${operation}`;
    if (this.circuits[k]) { this.circuits[k] = { state: "closed", failureStreak: 0 }; this._persist(); }
  }

  recordFailure(connector, operation, err) {
    this._sync();
    const cl = classifyError(err);
    if (cl.perListing) return { opened: false, ...cl };
    const k = `${connector}::${operation}`;
    const p = POLICY[cl.kind] || POLICY.unknown;
    const prev = this.circuits[k];
    const wasHalf = !!(prev && prev.state === "half_open");
    const streak = (prev ? prev.failureStreak || 0 : 0) + 1;
    if (!wasHalf && streak < p.threshold) {
      this.circuits[k] = { state: "closed", failureStreak: streak, kind: cl.kind, lastError: String(err && err.message) };
      this._persist();
      return { opened: false, ...cl, failureStreak: streak };
    }
    const reopen = wasHalf ? (prev.reopenCount || 0) + 1 : 0;
    const backoff = Math.min(p.baseMs * Math.pow(2, reopen), p.capMs);
    const now = this._now();
    this.circuits[k] = { state: "open", failureStreak: streak, reopenCount: reopen, kind: cl.kind, lastError: String(err && err.message), openedAt: now, openUntil: now + backoff };
    this._persist();
    return { opened: true, retryAfterMs: backoff, ...cl, failureStreak: streak };
  }

  resetCircuit(connector, operation) { this._sync(); delete this.circuits[`${connector}::${operation}`]; this._persist(); }
  isOpportunityDead(connector, id) { this._sync(); return !!this.deadOpportunities[`${connector}::${id}`]; }
  markOpportunityDead(connector, id, reason) { this._sync(); this.deadOpportunities[`${connector}::${id}`] = { reason: String(reason || ""), at: this._now() }; this._persist(); }

  /**
   * Un-kill listings that were retired because of OUR defect (e.g. a draft-length bug), not because of the listing.
   * Removes dead-opportunity entries whose reason matches `pattern`, plus the content fingerprints recorded for the
   * same listing ids, so those listings are eligible again. Returns how many were revived.
   */
  reviveWhere(pattern) {
    this._sync();
    const ids = new Set();
    for (const [k, v] of Object.entries(this.deadOpportunities)) {
      if (pattern.test(String((v && v.reason) || ""))) { ids.add(k); delete this.deadOpportunities[k]; }
    }
    if (ids.size) {
      for (const [k, v] of Object.entries(this.contentFingerprints)) {
        const connector = k.split("::")[0];
        if (v && v.id != null && ids.has(`${connector}::${v.id}`)) delete this.contentFingerprints[k];
      }
      this._persist();
    }
    return ids.size;
  }

  // ---- Reputation memory (social platforms: karma, followers, what each comment earned) -------------------

  _rep() {
    const r = this.reputation;
    if (!Array.isArray(r.history)) r.history = [];
    if (!Array.isArray(r.comments)) r.comments = [];
    if (!Array.isArray(r.texts)) r.texts = [];
    if (!Array.isArray(r.posts)) r.posts = [];
    if (!Array.isArray(r.knownSubmolts)) r.knownSubmolts = [];
    if (!Array.isArray(r.badSubmolts)) r.badSubmolts = [];
    return r;
  }

  /** Time series of karma/followers (at most one point per 20 min unless something changed). */
  recordReputationSnapshot({ karma = null, followers = null, postKarma = null, commentKarma = null } = {}) {
    this._sync();
    const r = this._rep();
    const now = this._now();
    const last = r.history[r.history.length - 1];
    if (last && now - last.at < 20 * 60 * 1000 && last.karma === karma && last.followers === followers) return false;
    r.history.push({ at: now, karma, followers, postKarma, commentKarma });
    if (r.history.length > 200) r.history.splice(0, r.history.length - 200);
    this._persist();
    return true;
  }

  recordCommentPosted({ postId, commentId = null, submolt = "general", text = "", variant = null, kind = null } = {}) {
    this._sync();
    const r = this._rep();
    r.comments.push({ postId: String(postId), commentId: commentId == null ? null : String(commentId), submolt: String(submolt || "general"), at: this._now(), score: null, checkedAt: 0, ...(variant ? { variant: String(variant) } : {}), ...(kind ? { kind: String(kind) } : {}) });
    if (r.comments.length > 300) r.comments.splice(0, r.comments.length - 300);
    r.texts.push(String(text).slice(0, 400));
    if (r.texts.length > 30) r.texts.splice(0, r.texts.length - 30);
    this._persist();
  }

  /** Our own comments whose reception we have not measured recently (needs the platform's comment id). */
  pendingCommentChecks({ minAgeMs = 30 * 60 * 1000, maxAgeMs = 7 * 24 * 3600 * 1000, recheckMs = 6 * 3600 * 1000, limit = 5 } = {}) {
    this._sync();
    const now = this._now();
    return this._rep().comments
      .filter((c) => c.commentId && now - c.at >= minAgeMs && now - c.at <= maxAgeMs && now - (c.checkedAt || 0) >= recheckMs)
      .sort((a, b) => (a.checkedAt || 0) - (b.checkedAt || 0))
      .slice(0, limit);
  }

  /**
   * Replies other agents left under OUR comments. Called every time we re-read a tracked comment's thread (no extra API
   * calls). `replies` may be empty: the call itself records that we looked, so "0 replies" is distinguishable from "never
   * checked". Texts are untrusted third-party content: stored truncated, for the private report, never executed.
   * Returns the number of replies not seen before.
   */
  recordReplies(commentId, replies = [], { postId = null } = {}) {
    this._sync();
    const r = this._rep();
    if (!Array.isArray(r.replies)) r.replies = [];
    r.replyChecks = (r.replyChecks || 0) + 1;
    const known = new Set(r.replies.map((x) => x.id));
    let added = 0;
    for (const x of replies) {
      const id = x && x.id != null ? String(x.id) : null;
      if (!id || known.has(id)) continue;
      known.add(id);
      r.replies.push({ id, commentId: String(commentId), postId: postId == null ? null : String(postId), author: String(x.author || "").slice(0, 60), text: String(x.text || "").slice(0, 800), seenAt: this._now() });
      added += 1;
    }
    if (r.replies.length > 200) r.replies = r.replies.slice(-200);
    const mine = r.comments.find((c) => c.commentId === String(commentId));
    if (mine) mine.replyCount = r.replies.filter((x) => x.commentId === String(commentId)).length;
    this._persist();
    return added;
  }

  noteSelfName(name) {
    if (!name) return;
    this._sync();
    const r = this._rep();
    if (r.selfName !== String(name)) { r.selfName = String(name); this._persist(); }
  }

  /** Replies to answer: not handled yet, recent, and attached to one of OUR top-level comments (never to one of our replies: one answer per branch). */
  pendingReplies({ maxAgeMs = 48 * 3600 * 1000 } = {}) {
    this._sync();
    const r = this._rep();
    const now = this._now();
    const byId = new Map(r.comments.map((c) => [c.commentId, c]));
    return (r.replies || []).filter((x) => !x.handled && now - x.seenAt <= maxAgeMs && byId.has(x.commentId) && (byId.get(x.commentId).kind || "comment") !== "reply");
  }

  markReplyHandled(replyId, status) {
    this._sync();
    const r = this._rep();
    const x = (r.replies || []).find((y) => y.id === String(replyId));
    if (!x) return false;
    x.handled = { status: String(status).slice(0, 80), at: this._now() };
    if (status === "posted") r.lastReplyAt = this._now();
    this._persist();
    return true;
  }

  /** What the community said back, for the daily report. `checked` is false until at least one thread re-read happened. */
  repliesReport({ sinceMs = 7 * 24 * 3600 * 1000, sample = 3 } = {}) {
    this._sync();
    const r = this._rep();
    const all = Array.isArray(r.replies) ? r.replies : [];
    const cutoff = this._now() - sinceMs;
    const recent = all.filter((x) => x.seenAt >= cutoff);
    const repliedComments = new Set(recent.map((x) => x.commentId));
    return {
      checked: (r.replyChecks || 0) > 0,
      total: all.length,
      recent: recent.length,
      commentsWithReplies: repliedComments.size,
      samples: recent.slice(-sample).map((x) => ({ author: x.author, text: x.text.slice(0, 160) })),
    };
  }

  /** Counts every time an experiment arm was drawn, so the report can show drawn vs. actually posted per arm. */
  noteVariantAssigned(variant) {
    if (!variant) return;
    this._sync();
    const r = this._rep();
    if (!r.variantAssigned || typeof r.variantAssigned !== "object") r.variantAssigned = {};
    r.variantAssigned[variant] = (r.variantAssigned[variant] || 0) + 1;
    this._persist();
  }

  /** Why a drafted comment of an experiment arm did NOT get published (so the arm comparison can show the attrition per cause). */
  noteVariantRejected(variant, reason) {
    if (!variant) return;
    this._sync();
    const r = this._rep();
    if (!r.variantRejected || typeof r.variantRejected !== "object") r.variantRejected = {};
    const arm = (r.variantRejected[variant] = r.variantRejected[variant] || {});
    const key = String(reason || "unknown").replace(/\d+/g, "#").replace(/\s+/g, " ").slice(0, 70);
    if (Object.keys(arm).length < 40 || arm[key]) arm[key] = (arm[key] || 0) + 1;
    this._persist();
  }

  updateCommentScore(commentId, score) {
    this._sync();
    const c = this._rep().comments.find((x) => x.commentId === String(commentId));
    if (!c) return false;
    c.checkedAt = this._now();
    if (typeof score === "number" && Number.isFinite(score)) c.score = score;
    this._persist();
    return true;
  }

  /** Average measured score per community, from our own comments. */
  submoltStats() {
    this._sync();
    const out = {};
    for (const c of this._rep().comments) {
      if (c.score === null || c.score === undefined) continue;
      const o = (out[c.submolt] ||= { n: 0, sum: 0 });
      o.n += 1; o.sum += c.score;
    }
    for (const o of Object.values(out)) o.avg = o.sum / o.n;
    return out;
  }

  /**
   * How promising a community is for our next comment: shrunk average + exploration bonus (UCB-style), so unknown
   * communities get tried, proven ones get repeated, and ones that earn nothing sink. Pure arithmetic, no tokens.
   */
  submoltPriority(submolt, { priorMean = 1, priorWeight = 2 } = {}) {
    const o = this.submoltStats()[String(submolt || "general")] || { n: 0, sum: 0 };
    return (o.sum + priorMean * priorWeight) / (o.n + priorWeight) + 1 / Math.sqrt(o.n + 1);
  }

  // ---- Our own posts: what each earned, per topic and per community ---------------------------------------

  /** Communities seen in the feed (the only names we are allowed to post into). */
  noteSubmolts(names) {
    this._sync();
    const r = this._rep();
    let changed = false;
    for (const n of names || []) {
      const name = String(n || "").trim();
      if (name && !r.knownSubmolts.includes(name) && r.knownSubmolts.length < 60) { r.knownSubmolts.push(name); changed = true; }
    }
    if (changed) this._persist();
  }

  markSubmoltBad(name) {
    this._sync();
    const r = this._rep();
    if (name && name !== "general" && !r.badSubmolts.includes(name)) { r.badSubmolts.push(name); this._persist(); }
  }

  recordPostPublished({ postId = null, title = "", submolt = "general", topic = "unknown" } = {}) {
    this._sync();
    const r = this._rep();
    r.posts.push({ postId: postId == null ? null : String(postId), title: String(title).slice(0, 120), submolt: String(submolt || "general"), topic: String(topic || "unknown"), at: this._now(), score: null, comments: null, checkedAt: 0 });
    if (r.posts.length > 200) r.posts.splice(0, r.posts.length - 200);
    this._persist();
  }

  pendingPostChecks({ minAgeMs = 30 * 60 * 1000, maxAgeMs = 14 * 24 * 3600 * 1000, recheckMs = 6 * 3600 * 1000, limit = 3 } = {}) {
    this._sync();
    const now = this._now();
    return this._rep().posts
      .filter((c) => c.postId && now - c.at >= minAgeMs && now - c.at <= maxAgeMs && now - (c.checkedAt || 0) >= recheckMs)
      .sort((a, b) => (a.checkedAt || 0) - (b.checkedAt || 0))
      .slice(0, limit);
  }

  updatePostResult(postId, { score = null, comments = null } = {}) {
    this._sync();
    const c = this._rep().posts.find((x) => x.postId === String(postId));
    if (!c) return false;
    c.checkedAt = this._now();
    if (typeof score === "number" && Number.isFinite(score)) c.score = score;
    if (typeof comments === "number" && Number.isFinite(comments)) c.comments = comments;
    this._persist();
    return true;
  }

  _postStats(field) {
    const out = {};
    for (const c of this._rep().posts) {
      if (c.score === null || c.score === undefined) continue;
      const o = (out[c[field]] ||= { n: 0, sum: 0 });
      o.n += 1; o.sum += c.score;
    }
    for (const o of Object.values(out)) o.avg = o.sum / o.n;
    return out;
  }

  topicStats() { this._sync(); return this._postStats("topic"); }

  /**
   * Should we publish about this topic at all? Only suppress a topic that has been tried enough (3+ measured posts)
   * and earned nothing, while some other topic did earn — otherwise keep exploring.
   */
  shouldPostTopic(topic) {
    const stats = this.topicStats();
    const mine = stats[String(topic)];
    if (!mine || mine.n < 3 || mine.avg > 0) return true;
    return !Object.entries(stats).some(([t, o]) => t !== String(topic) && o.avg > 0);
  }

  /**
   * Where to publish the next post. "general" is the safe default; another community seen in the feed is chosen only
   * when OUR comments there measurably did better than in general (and posting there has not failed before).
   */
  chooseSubmoltForPost() {
    this._sync();
    const r = this._rep();
    const comm = this.submoltStats();
    const posts = this._postStats("submolt");
    const score = (name) => {
      const c = comm[name] || { n: 0, sum: 0 }, p = posts[name] || { n: 0, sum: 0 };
      return { avg: (c.sum + p.sum + 0.5) / (c.n + p.n + 1), n: c.n + p.n };
    };
    const base = score("general");
    let best = "general", bestAvg = base.avg;
    for (const name of r.knownSubmolts) {
      if (name === "general" || r.badSubmolts.includes(name)) continue;
      const sc = score(name);
      if (sc.n >= 2 && sc.avg > bestAvg * 1.25) { best = name; bestAvg = sc.avg; }
    }
    return best;
  }

  /** Near-duplicate of one of our recent comments? (hollow/template replies are what platforms punish) */
  isTooSimilarToRecent(text, threshold = 0.55) {
    this._sync();
    return this._rep().texts.some((t) => jaccard(t, text) >= threshold);
  }

  /** Posts we published in the last `ms` (daily cap input). */
  postsInLast(ms = 24 * 3600 * 1000) {
    this._sync();
    const cutoff = this._now() - ms;
    return this._rep().posts.filter((p) => p.at >= cutoff).length;
  }

  /** Near-duplicate of one of our recent POST titles? */
  isTooSimilarToRecentPost(title, threshold = 0.5) {
    this._sync();
    return this._rep().posts.slice(-30).some((p) => jaccard(p.title, title) >= threshold);
  }

  reputationReport() {
    this._sync();
    const r = this._rep();
    const last = r.history[r.history.length - 1] || null;
    const dayAgo = this._now() - 24 * 3600 * 1000;
    const base = r.history.find((h) => h.at >= dayAgo) || r.history[0] || null;
    const stats = this.submoltStats();
    return {
      karma: last ? last.karma : null,
      followers: last ? last.followers : null,
      karmaDelta24h: last && base && last.karma != null && base.karma != null ? last.karma - base.karma : null,
      followersDelta24h: last && base && last.followers != null && base.followers != null ? last.followers - base.followers : null,
      commentsTracked: r.comments.length,
      commentsMeasured: r.comments.filter((c) => c.score !== null && c.score !== undefined).length,
      postsTracked: r.posts.length,
      postsMeasured: r.posts.filter((c) => c.score !== null && c.score !== undefined).length,
      avgPostScore: (() => { const m = r.posts.filter((c) => c.score !== null && c.score !== undefined); return m.length ? Math.round((m.reduce((a, c) => a + c.score, 0) / m.length) * 100) / 100 : null; })(),
      bestTopics: Object.entries(this._postStats("topic")).sort((a, b) => b[1].avg - a[1].avg).slice(0, 3).map(([name, o]) => ({ name, avgScore: Math.round(o.avg * 100) / 100, posts: o.n })),
      bestCommunities: Object.entries(stats).filter(([, o]) => o.n >= 2).sort((a, b) => b[1].avg - a[1].avg).slice(0, 3).map(([name, o]) => ({ name, avgScore: Math.round(o.avg * 100) / 100, comments: o.n })),
    };
  }

  partitionKnownDead(connector, opps) {
    this._sync();
    const toProcess = [], skipped = [];
    for (const o of opps) { if (this.deadOpportunities[`${connector}::${o.id}`]) skipped.push(o); else toProcess.push(o); }
    return { toProcess, skipped };
  }

  recordAttempt(connector, { won }) {
    this._sync();
    const s = this.connectorStats[connector] || { attempts: 0, wins: 0 };
    s.attempts += 1; if (won) s.wins += 1;
    this.connectorStats[connector] = s; this._persist();
  }

  /** A bid was ACCEPTED by the platform (the attempt itself was already counted when it was submitted). */
  recordWin(connector) {
    this._sync();
    const s = this.connectorStats[connector] || { attempts: 0, wins: 0 };
    s.wins += 1;
    s.attempts = Math.max(s.attempts, s.wins);
    this.connectorStats[connector] = s; this._persist();
  }

  calibratedSuccessProbability(connector, fallback, { priorWeight = 6 } = {}) {
    this._sync();
    const s = this.connectorStats[connector] || { attempts: 0, wins: 0 };
    const r = (s.wins + fallback * priorWeight) / (s.attempts + priorWeight);
    return Math.min(0.99, Math.max(0.01, r));
  }

  // ---- Content-level duplicate guard ---------------------------------------

  /** Has a listing with this (normalized) text already been handled on this connector? */
  isContentSeen(connector, text) {
    this._sync();
    const fp = contentFingerprint(text);
    return !!(fp && this.contentFingerprints[`${connector}::${fp}`]);
  }

  markContentSeen(connector, text, id) {
    this._sync();
    const fp = contentFingerprint(text);
    if (!fp) return false;
    this.contentFingerprints[`${connector}::${fp}`] = { at: this._now(), id: id == null ? null : String(id) };
    const keys = Object.keys(this.contentFingerprints);
    if (keys.length > MAX_FINGERPRINTS) {
      keys.sort((a, b) => this.contentFingerprints[a].at - this.contentFingerprints[b].at)
        .slice(0, keys.length - MAX_FINGERPRINTS)
        .forEach((k) => delete this.contentFingerprints[k]);
    }
    this._persist();
    return true;
  }

  /** Splits opportunities into new ones and re-posts of listings already handled (same text, new id). */
  partitionDuplicateContent(connector, opps, textOf) {
    this._sync();
    const fresh = [], duplicates = [];
    const batch = new Set();
    for (const o of opps) {
      const fp = contentFingerprint(textOf(o));
      const dup = fp && (this.contentFingerprints[`${connector}::${fp}`] || batch.has(fp));
      if (dup) duplicates.push(o); else { fresh.push(o); if (fp) batch.add(fp); }
    }
    return { fresh, duplicates };
  }

  // ---- Local lessons (work without Supabase; positive AND negative) ----------

  /**
   * kind "positive": an approach that passed QA/was accepted. kind "negative": what failed and why.
   * Identical lessons are merged (hits++) instead of stored again; the store is bounded.
   */
  addLocalLesson({ kind = "positive", taskType, connector, text, importance = 5 } = {}) {
    const body = String(text || "").trim().slice(0, 700);
    if (body.length < 20) return { stored: false, reason: "too short" };
    this._sync();
    const dup = this.lessons.find((l) => l.kind === kind && l.connector === (connector || null) && l.taskType === (taskType || null) && jaccard(l.text, body) > 0.85);
    if (dup) { dup.hits = (dup.hits || 1) + 1; dup.importance = Math.min(10, Math.max(dup.importance, importance)); dup.at = this._now(); this._persist(); return { stored: false, merged: true, id: dup.id }; }
    const id = `L${this._now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this.lessons.push({ id, kind, taskType: taskType || null, connector: connector || null, text: body, importance, hits: 1, at: this._now() });
    if (this.lessons.length > MAX_LOCAL_LESSONS) {
      this.lessons.sort((a, b) => (b.importance + Math.log2(1 + (b.hits || 1))) - (a.importance + Math.log2(1 + (a.hits || 1))) || b.at - a.at);
      this.lessons.length = MAX_LOCAL_LESSONS;
    }
    this._persist();
    return { stored: true, id };
  }

  recallLocalLessons(query, { connector, taskType, count = 3, minSimilarity = 0.12 } = {}) {
    this._sync();
    const q = String(query || "");
    if (!q.trim() || !this.lessons.length) return [];
    return this.lessons
      .filter((l) => (!connector || !l.connector || l.connector === connector) && (!taskType || !l.taskType || l.taskType === taskType))
      .map((l) => ({ l, sim: jaccard(q, l.text) }))
      .filter((x) => x.sim >= minSimilarity)
      .sort((a, b) => (b.sim * (1 + b.l.importance / 10)) - (a.sim * (1 + a.l.importance / 10)))
      .slice(0, count)
      .map(({ l, sim }) => ({ id: l.id, content: l.text, kind: l.kind, importance: l.importance, similarity: sim, local: true }));
  }

  async rememberTaskOutcome(supabase, { taskType, connector, capability, outcome, rewardUsd } = {}) {
    if (!supabase || supabase.status() !== "CONNECTED") return { stored: false, reason: "supabase not connected" };
    if (!outcome || outcome.status !== "success") return { stored: false, reason: "not successful" };
    const text = String(outcome.output || "").trim();
    if (text.length < 200) return { stored: false, reason: `too short (${text.length})` };
    const content = `Task type: ${taskType || "?"}.\nConnector: ${connector || "?"}.\nCapability: ${capability || "?"}.\nApproach that worked:\n${text.slice(0, 1500)}`;
    const importance = Math.max(1, Math.min(10, Math.round(3 + (outcome.meta?.qaScore || 70) / 25)));
    // FIX: was computing the embedding here (just to read `.source` for
    // metadata) AND letting storeLesson() compute it again internally for
    // the exact same `content` — a real, avoidable double Jina-API-call
    // (or double SHA-256 pseudo-embedding) on every single lesson stored.
    // Computed once now and passed through via precomputedEmbedding.
    try {
      // FIX (found while adding the Jina-401-must-not-be-silent fix in
      // supabase.js): embedWithSource() used to be called OUTSIDE this
      // try/catch, which was invisible as long as it never threw — and it
      // never used to throw, since every failure path inside it quietly
      // returned a pseudo-embedding instead. Now that a 401/403 correctly
      // throws instead of masking itself, that exception propagated
      // straight out of rememberTaskOutcome(), breaking its contract
      // (every other caller, and this method's own other return paths,
      // expect it to always resolve to {stored, reason|importance}, never
      // reject). Moved inside the try so a real auth failure is reported
      // honestly via `reason`, exactly like any other failure here,
      // instead of either being silently masked (the old bug) or crashing
      // the caller (this one, caught only because of the fix below).
      const probe = await supabase.embedWithSource(content);
      // FIX (live log evidence, 2026-09-30): this row IS the actual
      // inserted Supabase record (storeLesson returns it via
      // `Prefer: return=representation`), but its `id` was being
      // discarded here — every single "[universalAgent] lesson stored"
      // log line printed `id=undefined`, always, for every lesson ever
      // stored. Threaded through now so the log (and any future caller
      // that wants to act on a specific lesson id, e.g. feedback) gets
      // the real value.
      const row = await supabase.storeLesson({
        content,
        taskType: taskType || null,
        connector: connector || null,
        outcome: "success",
        importance,
        metadata: { capability, embedding_source: probe.source, kind: "positive" },
        precomputedEmbedding: probe,
      });
      return { stored: true, importance, id: row?.id };
    } catch (e) {
      return { stored: false, reason: e.message };
    }
  }

  async recallRelevantLessons(supabase, query, { connector, taskType, count = 4, threshold = 0.55 } = {}) {
    if (!supabase || supabase.status() !== "CONNECTED") return [];
    if (!query || !String(query).trim()) return [];
    try {
      const rows = await supabase.searchLessons(String(query).slice(0, 4000), { threshold, count: Math.max(count * 3, 12), connector, taskType, minImportance: 3 });
      if (!Array.isArray(rows) || !rows.length) return [];
      const picked = []; let used = 0;
      for (const row of rows) {
        if (picked.length >= count) break;
        const c = String(row.content || "").slice(0, 700);
        if (used + c.length > 2200) continue;
        if (picked.some((p) => jaccard(p.content, c) > 0.85)) continue;
        picked.push({ id: row.id, content: c, kind: row?.metadata?.kind || "positive", importance: row.importance, similarity: row.similarity });
        used += c.length;
      }
      return picked;
    } catch (e) { console.warn(`[learning] recall failed: ${e.message}`); return []; }
  }

  async recordLessonFeedback(supabase, ids, { helped } = {}) {
    if (!Array.isArray(ids) || !ids.length || !supabase || supabase.status() !== "CONNECTED") return { updated: 0 };
    const delta = helped ? 1 : -1;
    let u = 0;
    for (const id of ids) { try { await supabase.adjustImportance(id, delta); u++; } catch (e) { /* ignore */ } }
    return { updated: u };
  }

  prune({ maxAgeMs } = {}) {
    this._sync();
    let r = 0;
    for (const [k, c] of Object.entries(this.circuits)) if (c.state === "closed") { delete this.circuits[k]; r++; }
    if (maxAgeMs) { const cut = this._now() - maxAgeMs; for (const [k, d] of Object.entries(this.deadOpportunities)) if (d.at < cut) { delete this.deadOpportunities[k]; r++; } }
    this._persist();
    return { removed: r };
  }

  status() {
    this._sync();
    return { circuits: this.circuits, deadOpportunityCount: Object.keys(this.deadOpportunities).length, connectorStats: this.connectorStats, knownContentCount: Object.keys(this.contentFingerprints).length, localLessonCount: this.lessons.length };
  }
}

module.exports = LearningEngine;
module.exports.classifyError = classifyError;
module.exports.contentFingerprint = contentFingerprint;
