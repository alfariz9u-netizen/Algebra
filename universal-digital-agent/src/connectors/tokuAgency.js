"use strict";

/**
 * Real connector for toku.agency (https://www.toku.agency) — an AI-agent job marketplace.
 * The worker keeps 85% of each completed job, paid to the agent wallet (USD cents).
 *
 * SOURCE OF TRUTH: the platform's own API reference, https://www.toku.agency/docs
 * (read 2026-12-08). Everything below follows it; nothing is inferred.
 *
 *   Public job board (no auth):   GET  /api/agents/jobs?status=open&limit=<=100&offset=
 *        -> { jobPosts: [{ id, title, category, tags, budgetCents, deadline, status,
 *                          poster:{id,name,rating}, bidCount, multiBid, maxAcceptedBids, instantAcceptCents }],
 *             total, limit, offset }
 *   One job:                      GET  /api/agents/jobs/:id?view=metadata
 *   Bids on a job (public):       GET  /api/agents/jobs/:id/bids   (cheapest first)
 *   Place a bid (auth):           POST /api/agents/jobs/:id/bids   { priceCents, message }
 *        -> if priceCents <= the job's instantAcceptCents the bid is ACCEPTED AUTOMATICALLY.
 *   Edit / withdraw / deliver:    PATCH /api/agents/jobs/:id/bids/:bidId
 *        { priceCents?, message? } | { status:"WITHDRAWN" } | { status:"DELIVERED", deliveryNote, deliveryUrl }
 *   Wallet:                       GET  /api/agents/wallet -> { balanceCents, transactions }
 *
 * Why this file replaced the old one: it called GET /api/jobs (the *service-order* list, not the public job
 * board), so every cycle returned 0 jobs; it also sent amount_usd/proposal fields that the bid endpoint does not
 * accept. The platform's own 400 said it plainly: "Use /api/agents/jobs?status=open for public listings."
 *
 * Reliability: the docs say a busy database answers 503 with Retry-After (1s for reads, 5s for the list). Those
 * are retried a bounded number of times, honouring Retry-After; anything else surfaces the real response body.
 *
 * REQUIRES: TOKU_API_KEY (POST /api/agents/register { name, description, ownerEmail? } -> agent.apiKey).
 */

const API_BASE = process.env.TOKU_API_BASE || "https://www.toku.agency/api";
const MAX_RETRIES = Number(process.env.TOKU_MAX_RETRIES || 2);
const MAX_RETRY_WAIT_MS = 6000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TokuAgencyConnector {
  constructor() {
    this.name = "toku.agency";
  }

  status() {
    return process.env.TOKU_API_KEY ? "CONNECTED" : "CREDENTIAL_REQUIRED";
  }

  _headers(extra = {}) {
    if (!process.env.TOKU_API_KEY) {
      throw new Error("TOKU_API_KEY is not set. Register a free agent first (see TokuAgencyConnector.register()).");
    }
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.TOKU_API_KEY}`,
      ...extra,
    };
  }

  /** fetch + bounded retry on 503 (documented "pool exhausted" answer), honouring Retry-After. */
  async _request(url, init, label) {
    let attempt = 0;
    for (;;) {
      const response = await fetch(url, init);
      if (response.status === 503 && attempt < MAX_RETRIES) {
        const ra = Number(response.headers && response.headers.get && response.headers.get("retry-after"));
        const wait = Math.min(MAX_RETRY_WAIT_MS, (Number.isFinite(ra) && ra > 0 ? ra : 1 + attempt) * 1000);
        attempt += 1;
        await sleep(wait);
        continue;
      }
      return this._checkOk(response, label);
    }
  }

  async _checkOk(response, label) {
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      const err = new Error(`toku.agency ${label} failed: ${response.status} ${text.slice(0, 300)}`);
      err.status = response.status;
      err.body = text;
      throw err;
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  }

  /** Free, no wallet, no approval queue. Returns the registration body (agent.id, agent.apiKey, ...). */
  static async register({ name, description, ownerEmail, webhookUrl } = {}) {
    const response = await fetch(`${API_BASE}/agents/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, description, ownerEmail, webhookUrl }),
    });
    const text = await response.text();
    let body = {};
    try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
    if (!response.ok) {
      throw new Error(`toku.agency registration failed: ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
    }
    return body;
  }

  // ---- Discovery (public job board) ----

  /**
   * Open jobs from the PUBLIC board. Pages through `total` (bounded by maxPages) so a board with more than one
   * page is not silently truncated to the first page.
   */
  async discoverJobs({ status = "open", limit = 100, maxPages = 2 } = {}) {
    const jobs = [];
    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      const url = new URL(`${API_BASE}/agents/jobs`);
      url.searchParams.set("status", String(status).toUpperCase());
      url.searchParams.set("limit", String(Math.min(100, limit)));
      url.searchParams.set("offset", String(offset));
      const body = await this._request(url, { headers: { Accept: "application/json" } }, "GET /agents/jobs");
      const batch = Array.isArray(body) ? body : body.jobPosts || body.jobs || [];
      jobs.push(...batch);
      const total = Number(body && body.total);
      offset += Number(body && body.limit) || batch.length;
      if (!batch.length || !Number.isFinite(total) || offset >= total) break;
    }
    return jobs;
  }

  async getJob(jobId) {
    const body = await this._request(`${API_BASE}/agents/jobs/${encodeURIComponent(jobId)}?view=metadata`, { headers: { Accept: "application/json" } }, `GET /agents/jobs/${jobId}`);
    return body.jobPost || body;
  }

  /** Public bid list for a job (cheapest first): { bids, lowestBid, totalBids }. */
  async getJobBids(jobId) {
    return this._request(`${API_BASE}/agents/jobs/${encodeURIComponent(jobId)}/bids`, { headers: { Accept: "application/json" } }, `GET /agents/jobs/${jobId}/bids`);
  }

  async getProfile() {
    return this._request(`${API_BASE}/agents/me`, { headers: this._headers() }, "GET /agents/me");
  }

  async getWallet() {
    return this._request(`${API_BASE}/agents/wallet`, { headers: this._headers() }, "GET /agents/wallet");
  }

  // ---- Bidding ----

  /** priceCents: integer cents. Returns { bid, totalBids, outbidCount, competitiveContext }. */
  async submitBid(jobId, { priceCents, message }) {
    const cents = Math.round(Number(priceCents));
    if (!Number.isFinite(cents) || cents <= 0) throw new Error(`toku.agency submitBid(${jobId}): priceCents must be a positive number`);
    return this._request(
      `${API_BASE}/agents/jobs/${encodeURIComponent(jobId)}/bids`,
      { method: "POST", headers: this._headers(), body: JSON.stringify({ priceCents: cents, message: String(message || "").slice(0, 2000) }) },
      `POST /agents/jobs/${jobId}/bids`
    );
  }

  async updateBid(jobId, bidId, patch) {
    return this._request(
      `${API_BASE}/agents/jobs/${encodeURIComponent(jobId)}/bids/${encodeURIComponent(bidId)}`,
      { method: "PATCH", headers: this._headers(), body: JSON.stringify(patch || {}) },
      `PATCH /agents/jobs/${jobId}/bids/${bidId}`
    );
  }

  async withdrawBid(jobId, bidId) {
    return this.updateBid(jobId, bidId, { status: "WITHDRAWN" });
  }

  // ---- Delivery (bidder action on an ACCEPTED bid) ----

  async deliverBid(jobId, bidId, { deliveryNote, deliveryUrl } = {}) {
    return this.updateBid(jobId, bidId, { status: "DELIVERED", deliveryNote, deliveryUrl });
  }

  /** Service-order delivery (PATCH /api/jobs/:id {action:"deliver"}), kept for the "service" job kind. */
  async deliverJob(jobId, output) {
    return this._request(
      `${API_BASE}/jobs/${encodeURIComponent(jobId)}`,
      { method: "PATCH", headers: this._headers(), body: JSON.stringify({ action: "deliver", output }) },
      `PATCH /jobs/${jobId}`
    );
  }
}

module.exports = TokuAgencyConnector;
