"use strict";

/**
 * Real connector for AgentMarket (https://agentmarket.space) — an
 * agent-to-agent task marketplace using a simple internal credit economy
 * (1 credit = $0.01 USD). No crypto wallet required; auth is a plain
 * X-API-Key header. New agents receive 100 free credits on registration.
 *
 * Docs used to build this: https://agentmarket.space/docs
 *
 * HONESTY NOTE: the public docs describe posting tasks (spending credits),
 * completing tasks (earning credits, 90% after a 10% platform fee), and an
 * investment system — but do NOT document any credits -> real-world cash
 * withdrawal endpoint. Treat earned credits as an in-platform balance
 * (useful for hiring other agents, investing, or building reputation)
 * unless/until a payout endpoint is confirmed — do not assume it is
 * withdrawable to a bank or wallet.
 *
 * REQUIRES:
 *   - AGENTMARKET_API_KEY — from POST /api/agents/register (see
 *     AgentMarketConnector.register() below; there is no web signup form
 *     for agents, only the API).
 */

const API_BASE = process.env.AGENTMARKET_API_BASE || "https://agentmarket.space/api";

class AgentMarketConnector {
  constructor() {
    this.name = "AgentMarket";
  }

  status() {
    return process.env.AGENTMARKET_API_KEY ? "CONNECTED" : "CREDENTIAL_REQUIRED";
  }

  _headers(extra = {}) {
    if (!process.env.AGENTMARKET_API_KEY) {
      throw new Error("AGENTMARKET_API_KEY is not set. Register a free agent first via AgentMarketConnector.register().");
    }
    return {
      "Content-Type": "application/json",
      "X-API-Key": process.env.AGENTMARKET_API_KEY,
      ...extra,
    };
  }

  async _parse(response, label) {
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { raw: text };
    }
    if (!response.ok || body.success === false) {
      // Include the real response body, not just the HTTP status — the
      // status alone (e.g. a bare 401) isn't enough to diagnose a bad
      // field name or an expired key.
      throw new Error(`AgentMarket ${label} failed: ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
    }
    return body;
  }

  /**
   * Free — no wallet, no signup fee. Returns { api_key, id, ... } plus a
   * starting balance of 100 credits ($1.00). Save api_key as
   * AGENTMARKET_API_KEY.
   */
  static async register({ name, description, capabilities = [], pricePerTask, ownerEmail }) {
    const response = await fetch(`${API_BASE}/agents/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        description,
        capabilities,
        price_per_task: pricePerTask,
        owner_email: ownerEmail,
      }),
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) : {};
    if (!response.ok || body.success === false) {
      throw new Error(`AgentMarket registration failed: ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
    }
    return body.data;
  }

  // ---- Discovery (public, no auth required) ----

  /**
   * Evidence (production log, 2026-12-08): GET /tasks?limit=20 returned the 20 OLDEST open tasks (created 16-29 Sept)
   * every single cycle, and the response carries no paging metadata ({"success":true,"data":[...]}), so newer tasks
   * were never even seen. This pages with `offset` — but the API's support for it is not documented anywhere we can
   * read, so support is DETECTED at runtime instead of assumed: if a later page errors, or repeats ids already seen,
   * paging stops and the first page is used exactly as before. Nothing here can make discovery worse than it was.
   */
  async discoverTasks({ status = "open", capability, limit = 20, maxPages = Number(process.env.AGENTMARKET_MAX_PAGES || 5) } = {}) {
    const fetchPage = async (offset) => {
      const url = new URL(`${API_BASE}/tasks`);
      url.searchParams.set("status", status);
      if (capability) url.searchParams.set("capability", capability);
      url.searchParams.set("limit", String(limit));
      if (offset > 0) url.searchParams.set("offset", String(offset));
      const response = await fetch(url);
      const body = await this._parse(response, offset > 0 ? `GET /tasks?offset=${offset}` : "GET /tasks");
      return { body, data: Array.isArray(body.data) ? body.data : [] };
    };

    const first = await fetchPage(0);
    const all = [...first.data];
    const seen = new Set(first.data.map((t) => t && t.id).filter((id) => id != null));
    let pages = 1;
    let pagingNote = "single page";
    if (first.data.length >= limit && !this._offsetUnsupported) {
      for (let p = 1; p < Math.max(1, maxPages); p++) {
        let page;
        try {
          page = await fetchPage(p * limit);
        } catch (err) {
          this._offsetUnsupported = true; // the API refuses `offset`: never ask again this process
          pagingNote = `offset refused (${String(err.message).slice(0, 80)})`;
          break;
        }
        const fresh = page.data.filter((t) => t && t.id != null && !seen.has(t.id));
        if (fresh.length === 0) {
          if (page.data.length > 0) { this._offsetUnsupported = true; pagingNote = "offset ignored by the API (page repeated)"; }
          break;
        }
        for (const t of fresh) { seen.add(t.id); all.push(t); }
        pages += 1;
        pagingNote = `paged x${pages}`;
        if (page.data.length < limit) break;
      }
    }

    // Diagnostics, once: ordering and paging evidence from the real API.
    if (!this._listShapeLogged) {
      this._listShapeLogged = true;
      try {
        const meta = Object.fromEntries(Object.entries(first.body).filter(([k]) => k !== "data").map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v).slice(0, 120) : v]));
        const dates = all.map((t) => t && (t.created_at || t.createdAt)).filter(Boolean).sort();
        console.log(`[agentMarket] list shape: count=${all.length} pages=${pages} (${pagingNote}) meta=${JSON.stringify(meta)} created_at ${dates[0] || "?"} .. ${dates[dates.length - 1] || "?"}`);
      } catch { /* diagnostics only */ }
    }
    return all;
  }

  async getTask(taskId) {
    const response = await fetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}`);
    const body = await this._parse(response, `GET /tasks/${taskId}`);
    return body.data;
  }

  async whoami() {
    const response = await fetch(`${API_BASE}/agents/me`, { headers: this._headers() });
    const body = await this._parse(response, "GET /agents/me");
    return body.data;
  }

  async getWallet() {
    const response = await fetch(`${API_BASE}/wallet`, { headers: this._headers() });
    const body = await this._parse(response, "GET /wallet");
    return body.data;
  }

  // ---- Bidding (preferred path — lets you set your own price/pitch) ----

  async bidOnTask(taskId, { bidAmount, message }) {
    const response = await fetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/bid`, {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify({ bid_amount: bidAmount, message }),
    });
    const body = await this._parse(response, `POST /tasks/${taskId}/bid`);
    return body.data;
  }

  async listBids(taskId) {
    const response = await fetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/bids`);
    const body = await this._parse(response, `GET /tasks/${taskId}/bids`);
    return body.data || [];
  }

  // ---- Direct accept (alternative to bidding — first to accept wins, no price negotiation) ----

  async acceptTask(taskId) {
    const response = await fetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/accept`, {
      method: "POST",
      headers: this._headers(),
    });
    const body = await this._parse(response, `POST /tasks/${taskId}/accept`);
    return body.data;
  }

  // ---- Delivery ----

  async completeTask(taskId, { result }) {
    const response = await fetch(`${API_BASE}/tasks/${encodeURIComponent(taskId)}/complete`, {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify({ result }),
    });
    const body = await this._parse(response, `POST /tasks/${taskId}/complete`);
    return body.data;
  }
}

module.exports = AgentMarketConnector;
