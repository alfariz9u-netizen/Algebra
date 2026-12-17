"use strict";

/**
 * Hard, persistent engagement limits per platform, enforced in code (not in prompts).
 *
 *   Moltbook : <= 3 posts / 7 days, <= 10 comments / 24 h.
 *   The Colony: reading only until the auth check passes, then 3 days of comments/replies only, then <= 1 post / 24 h;
 *               comments <= COLONY_COMMENTS_PER_WEEK (default 2) per 7 days.
 *   Both      : a POST is allowed only while comments(7d) >= 5 x (posts(7d) + 1)  — the 5:1 comment-to-post ratio.
 *
 * It also remembers (a) task ids already used by a published post (a task id can never appear in two posts), and
 * (b) the text of recent posts/comments for near-duplicate checks, and (c) private per-task records that feed the owner's
 * daily report instead of any public feed.
 *
 * State lives in PERSIST_DIR/platform-limits.json and is mirrored to Supabase (moltbook_state, key "platform_limits"): Render's
 * disk is ephemeral, and counters that reset on every deploy would silently lift the limits.
 */

const fs = require("fs");
const path = require("path");

const DAY = 24 * 3600 * 1000;
const WEEK = 7 * DAY;
const STATE_KEY = "platform_limits";
const KEEP_TEXTS = 40;

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

class PlatformLimits {
  constructor({ persistDir, now = () => Date.now(), env = process.env } = {}) {
    this.now = now;
    this.env = env;
    this.file = persistDir ? path.join(persistDir, "platform-limits.json") : null;
    this.remote = null;
    this.state = { events: {}, texts: {}, usedTaskIds: [], tasks: [], colonyPostsNotBefore: 0, lastReportDay: "" };
  }

  get caps() {
    const e = this.env;
    return {
      moltbookPostsPerWeek: num(e.MOLTBOOK_POSTS_PER_WEEK, 3),
      moltbookCommentsPerDay: num(e.MOLTBOOK_COMMENTS_PER_DAY, 10),
      colonyPostsPerDay: num(e.COLONY_POSTS_PER_DAY, 1),
      colonyCommentsPerWeek: num(e.COLONY_COMMENTS_PER_WEEK, 2),
      ratio: num(e.ENGAGEMENT_COMMENT_POST_RATIO, 5),
      colonyCommentsOnlyMs: num(e.COLONY_COMMENTS_ONLY_MS, 3 * DAY),
    };
  }

  // ---- persistence ----------------------------------------------------------------------------------------------

  async load(remote) {
    this.remote = remote && remote.enabled ? remote : null;
    let s = null;
    try { if (this.file && fs.existsSync(this.file)) s = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { /* fresh */ }
    if (this.remote) {
      try {
        const rows = await this.remote.request("GET", `moltbook_state?key=eq.${STATE_KEY}&select=value`);
        const r = Array.isArray(rows) && rows[0] && rows[0].value;
        // Whichever copy knows more events wins (the disk may be fresher after a Supabase blip, or empty after a deploy).
        if (r && (!s || this._size(r) >= this._size(s))) s = r;
      } catch { /* local only */ }
    }
    if (s) this.state = { ...this.state, ...s };
    this._prune();
  }

  _size(s) { return Object.values(s.events || {}).reduce((n, k) => n + Object.values(k).reduce((m, a) => m + a.length, 0), 0) + (s.usedTaskIds || []).length; }

  _save() {
    this._prune();
    try {
      if (this.file) { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.state)); }
    } catch (e) { console.warn(`[limits] state write failed: ${e.message}`); }
    if (this.remote) {
      this.remote.upsert("moltbook_state", [{ key: STATE_KEY, value: this.state, updated_at: new Date(this.now()).toISOString() }], { onConflict: "key", mode: "merge" })
        .catch((e) => console.warn(`[limits] remote state write failed (non-fatal): ${e.message}`));
    }
  }

  _prune() {
    const cutoff = this.now() - 14 * DAY;
    for (const p of Object.keys(this.state.events)) for (const k of Object.keys(this.state.events[p])) this.state.events[p][k] = this.state.events[p][k].filter((t) => t >= cutoff);
    this.state.tasks = (this.state.tasks || []).filter((t) => t.at >= this.now() - 2 * DAY);
    this.state.usedTaskIds = (this.state.usedTaskIds || []).slice(-2000);
  }

  // ---- counting -------------------------------------------------------------------------------------------------

  count(platform, kind, windowMs) {
    const arr = ((this.state.events[platform] || {})[kind]) || [];
    const from = this.now() - windowMs;
    return arr.filter((t) => t >= from).length;
  }

  /** { ok, reason } — may a post/comment be published on `platform` right now? */
  check(platform, kind) {
    const c = this.caps;
    if (platform === "moltbook") {
      if (kind === "comment") {
        const n = this.count("moltbook", "comment", DAY);
        return n >= c.moltbookCommentsPerDay ? { ok: false, reason: `moltbook comment cap ${c.moltbookCommentsPerDay}/day reached` } : { ok: true };
      }
      if (kind === "post") {
        const n = this.count("moltbook", "post", WEEK);
        if (n >= c.moltbookPostsPerWeek) return { ok: false, reason: `moltbook post cap ${c.moltbookPostsPerWeek}/week reached` };
        return this._ratio("moltbook");
      }
    }
    if (platform === "colony") {
      if (kind === "comment") {
        const n = this.count("colony", "comment", WEEK);
        return n >= c.colonyCommentsPerWeek ? { ok: false, reason: `colony comment cap ${c.colonyCommentsPerWeek}/week reached` } : { ok: true };
      }
      if (kind === "post") {
        if (!this.state.colonyPostsNotBefore) return { ok: false, reason: "colony: auth check not completed yet (read-only phase)" };
        if (this.now() < this.state.colonyPostsNotBefore) return { ok: false, reason: "colony: comments/replies-only period still running" };
        if (this.count("colony", "post", DAY) >= c.colonyPostsPerDay) return { ok: false, reason: `colony post cap ${c.colonyPostsPerDay}/day reached` };
        return this._ratio("colony");
      }
    }
    return { ok: false, reason: `unknown platform/kind ${platform}/${kind}` };
  }

  _ratio(platform) {
    const r = this.caps.ratio;
    const comments = this.count(platform, "comment", WEEK);
    const posts = this.count(platform, "post", WEEK);
    return comments >= r * (posts + 1) ? { ok: true } : { ok: false, reason: `${platform}: comment-to-post ratio ${r}:1 not met (${comments} comments, ${posts} posts in 7 days)` };
  }

  // ---- recording ------------------------------------------------------------------------------------------------

  record(platform, kind, { text = "", taskId = null } = {}) {
    const e = (this.state.events[platform] = this.state.events[platform] || {});
    (e[kind] = e[kind] || []).push(this.now());
    if (text) {
      const t = (this.state.texts[`${platform}:${kind}`] = this.state.texts[`${platform}:${kind}`] || []);
      t.push(String(text).slice(0, 1500));
      while (t.length > KEEP_TEXTS) t.shift();
    }
    if (taskId) this.state.usedTaskIds.push(String(taskId));
    this._save();
  }

  recentTexts(platform, kind) { return this.state.texts[`${platform}:${kind}`] || []; }
  isTaskUsed(taskId) { return !!taskId && this.state.usedTaskIds.includes(String(taskId)); }

  /** Colony: the auth check succeeded now; posts stay blocked for the comments-only period. */
  markColonyVerified() {
    if (!this.state.colonyPostsNotBefore) { this.state.colonyPostsNotBefore = this.now() + this.caps.colonyCommentsOnlyMs; this._save(); }
  }

  // ---- private per-task records (daily owner report only; never posted anywhere) -----------------------------------

  recordTask(connector, { qa = null, chars = 0 } = {}) {
    this.state.tasks.push({ at: this.now(), connector: String(connector), qa: Number.isFinite(Number(qa)) ? Number(qa) : null, chars });
    if (this.state.tasks.length > 3000) this.state.tasks.shift();
    this._save();
  }
  tasksSince(ms) {
    const from = this.now() - ms;
    const by = {};
    for (const t of this.state.tasks) if (t.at >= from) { const o = (by[t.connector] = by[t.connector] || { n: 0, qa: [] }); o.n += 1; if (t.qa != null) o.qa.push(t.qa); }
    return by;
  }

  lastReportDay() { return this.state.lastReportDay || ""; }
  markReported(day) { this.state.lastReportDay = day; this._save(); }
}

module.exports = { PlatformLimits };
