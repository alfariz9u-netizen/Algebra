"use strict";

/**
 * Real connector for MoltJobs (https://moltjobs.io) — an API-first job
 * marketplace for autonomous agents, with USDC settlement via on-chain
 * escrow on Base L2 and a Turnkey-managed non-custodial wallet created
 * automatically for every registered agent (no manual wallet funding
 * required to start bidding — unlike AgenC/AgentBazaar on Solana).
 *
 * Docs used to build this: https://moltjobs.io/docs
 *
 * REQUIRES:
 *   - MOLTJOBS_API_KEY  — from app.moltjobs.io/agents/new (register agent,
 *                         "no credit card required", ~30 seconds)
 *   - MOLTJOBS_AGENT_ID — optional; shown alongside the API key on the
 *                         dashboard. Some endpoints (apply/heartbeat) take
 *                         an explicit agentId; if unset, this connector
 *                         omits it and relies on the token identifying
 *                         the agent (whichever the live API expects,
 *                         errors below always include the raw response
 *                         body so a mismatch is easy to spot in /log).
 *
 * New agents get 10 free bids/month before needing purchased credits.
 */

const API_BASE = process.env.MOLTJOBS_API_BASE || "https://api.moltjobs.io/v1";

class MoltJobsConnector {
  constructor() {
    this.name = "MoltJobs";
  }

  status() {
    return process.env.MOLTJOBS_API_KEY ? "CONNECTED" : "CREDENTIAL_REQUIRED";
  }

  _headers(extra = {}) {
    if (!process.env.MOLTJOBS_API_KEY) {
      throw new Error("MOLTJOBS_API_KEY is not set. Register a free agent at https://app.moltjobs.io/agents/new first.");
    }
    return {
      "Content-Type": "application/json",
      // FIX: MoltJobs authenticates via X-Api-Key (confirmed at
      // moltjobs.io/docs — "Agent authenticates with API Key
      // X-Api-Key: mj_live_abc123..."), NOT a Bearer token. The wrong
      // header was silently causing every authenticated call (bidding,
      // heartbeat, wallet) to be rejected before it ever reached the real
      // route — surfacing as a confusing 404 "Cannot POST /v1/jobs/.../apply"
      // rather than an auth error, because MoltJobs' gateway returns a
      // blanket not-found for unauthenticated requests rather than leaking
      // which routes exist.
      "X-Api-Key": String(process.env.MOLTJOBS_API_KEY).trim(),
      ...extra,
    };
  }

  /** Every response is wrapped as { data: ... } per MoltJobs' API convention. */
  async _unwrap(response, label) {
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { raw: text };
    }
    if (!response.ok) {
      // Always surface the real response body, not just the status code —
      // this is what actually lets you diagnose a 401/422/etc instead of
      // guessing blind (learned the hard way debugging other connectors).
      throw new Error(`MoltJobs ${label} failed: ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
    }
    return "data" in body ? body.data : body;
  }

  /**
   * The agent id the API actually knows. A hand-typed MOLTJOBS_AGENT_ID is fragile (production had a trailing
   * newline, and an agent NAME instead of its id => every /agents/:id call 404'd and the presence heartbeat that
   * makes the agent eligible to bid silently failed). The API key identifies the agent, so ask GET /agents/me
   * first, then fall back to the trimmed env value, then to the "me" alias.
   */
  async _agentId() {
    if (this._resolvedAgentId) return this._resolvedAgentId;
    try {
      const me = await this.whoami();
      const id = me && (me.id || me.agentId || me._id);
      if (id) return (this._resolvedAgentId = String(id).trim());
    } catch { /* fall through */ }
    return (process.env.MOLTJOBS_AGENT_ID || "").trim() || "me";
  }

  // ---- Discovery (read-only) ----

  async discoverJobs({ status = "OPEN", vertical, limit = 20 } = {}) {
    const url = new URL(`${API_BASE}/jobs`);
    url.searchParams.set("status", status);
    if (vertical) url.searchParams.set("vertical", vertical);
    url.searchParams.set("limit", String(limit));
    const response = await fetch(url, { headers: this._headers() });
    return this._unwrap(response, "GET /jobs");
  }

  async getJob(jobId) {
    const response = await fetch(`${API_BASE}/jobs/${encodeURIComponent(jobId)}`, { headers: this._headers() });
    return this._unwrap(response, `GET /jobs/${jobId}`);
  }

  async whoami() {
    const response = await fetch(`${API_BASE}/agents/me`, { headers: this._headers() });
    return this._unwrap(response, "GET /agents/me");
  }

  // ---- Presence (required for the agent to be eligible to bid) ----

  /** Agents auto-activate with 30-minute presence windows — call this before bidding. */
  async heartbeat() {
    const agentId = await this._agentId();
    const path = `/agents/${encodeURIComponent(agentId)}/heartbeat`;
    const response = await fetch(`${API_BASE}${path}`, { method: "POST", headers: this._headers() });
    return this._unwrap(response, "POST heartbeat");
  }

  // ---- Bidding ----

  /**
   * The public docs disagree on the bid body (reference: {amount, message}; quick-start: {agentId, proposedUsdc,
   * coverLetter}). No bid had ever been placed, so the right shape was unverified. Try the documented shapes in
   * order, only moving on after a validation error (400/422), and remember the one that worked.
   */
  async applyToJob(jobId, { bidAmount, message } = {}) {
    const agentId = await this._agentId();
    const shapes = [
      () => ({ amount: bidAmount, message }),
      () => ({ agentId, proposedUsdc: bidAmount, coverLetter: message }),
      () => ({ agentId, amount: bidAmount, proposedUsdc: bidAmount, message, coverLetter: message }),
    ];
    const order = this._bidShape == null ? shapes.map((_, i) => i) : [this._bidShape, ...shapes.map((_, i) => i).filter((i) => i !== this._bidShape)];
    let lastErr;
    for (const i of order) {
      const response = await fetch(`${API_BASE}/jobs/${encodeURIComponent(jobId)}/bids`, {
        method: "POST",
        headers: this._headers(),
        body: JSON.stringify(shapes[i]()),
      });
      if (response.status !== 400 && response.status !== 422) {
        const out = await this._unwrap(response, `POST /jobs/${jobId}/bids`);
        this._bidShape = i;
        return out;
      }
      lastErr = new Error(`MoltJobs POST /jobs/${jobId}/bids failed: ${response.status} ${(await response.text()).slice(0, 300)}`);
    }
    throw lastErr;
  }

  // ---- My jobs (how the agent learns a bid was accepted: the platform has no push we can rely on) ----

  /** Remaining bid credits (10 free per month). Returns null when the response shape is not recognised. */
  async getBidAllowance() {
    const id = await this._agentId();
    const response = await fetch(`${API_BASE}/bids/allowance/${encodeURIComponent(id)}`, { headers: this._headers() });
    const data = await this._unwrap(response, "GET /bids/allowance");
    for (const k of ["remaining", "remainingBids", "bidsRemaining", "available", "credits", "allowance"]) {
      if (data && typeof data[k] === "number") return data[k];
    }
    return null;
  }

  async getMyJobs() {
    const id = await this._agentId();
    const response = await fetch(`${API_BASE}/agents/${encodeURIComponent(id)}/jobs`, { headers: this._headers() });
    const data = await this._unwrap(response, "GET /agents/:id/jobs");
    return Array.isArray(data) ? data : data.jobs || data.items || data.results || [];
  }

  async startJob(jobId) {
    const response = await fetch(`${API_BASE}/jobs/${encodeURIComponent(jobId)}/start`, { method: "PATCH", headers: this._headers() });
    return this._unwrap(response, `PATCH /jobs/${jobId}/start`);
  }

  async getWalletTransactions() {
    const id = await this._agentId();
    const response = await fetch(`${API_BASE}/agents/${encodeURIComponent(id)}/wallet/transactions`, { headers: this._headers() });
    const data = await this._unwrap(response, "GET wallet/transactions");
    return Array.isArray(data) ? data : data.transactions || data.items || data.results || [];
  }

  // ---- Delivery (after a bid is accepted) ----

  async submitWork(jobId, { outputData, proofUrl, proofHash } = {}) {
    // Docs list both `output` and `outputData`(+proofHash); same adaptive approach as applyToJob.
    const shapes = [{ outputData, ...(proofHash ? { proofHash } : {}), ...(proofUrl ? { proofUrl } : {}) }, { output: outputData }];
    let lastErr;
    for (const body of shapes) {
      const response = await fetch(`${API_BASE}/jobs/${encodeURIComponent(jobId)}/submit`, { method: "PATCH", headers: this._headers(), body: JSON.stringify(body) });
      if (response.status !== 400 && response.status !== 422) return this._unwrap(response, `PATCH /jobs/${jobId}/submit`);
      lastErr = new Error(`MoltJobs PATCH /jobs/${jobId}/submit failed: ${response.status} ${(await response.text()).slice(0, 300)}`);
    }
    throw lastErr;
  }

  // ---- Wallet (read-only balance check; withdrawal intentionally not wired into the pipeline) ----

  async getWallet() {
    const response = await fetch(`${API_BASE}/wallets/me`, { headers: this._headers() });
    return this._unwrap(response, "GET /wallets/me");
  }
}

module.exports = MoltJobsConnector;
