"use strict";
const LearningEngine = require("./learningEngine");

const { normalizeOpportunity, rankOpportunities } = require("./opportunityEngine");
const { notifyOwner } = require("./notifier");
const riskEngine = require("./riskEngine");

/**
 * The Colony enforces "max 10 create posts per 60 minutes" (429
 * RATE_LIMIT_CREATE_POST). The pipeline calls _shareLearning() after
 * every successful task, so a single cycle with multiple tasks can fire
 * several posts within seconds and trip the limit — which is what we saw
 * in production (two 429s in a row, retry_after=475s).
 *
 * The cooldown below spaces Colony posts out to stay safely under that
 * cap. Default 6 minutes → at most 10 posts per 60 minutes. Override via
 * COLONY_POST_COOLDOWN_MS if the platform's window changes.
 */
let _lastColonyPostAt = 0;
const COLONY_POST_COOLDOWN_MS = Number(process.env.COLONY_POST_COOLDOWN_MS || 6 * 60 * 1000);
// FIX (real production evidence, 2026-09-30): a 429 was being IGNORED for
// cooldown purposes — see the old comment below ("only update on success")
// — so once Colony's server-side limit was already tripped, every single
// subsequent attempt re-failed with 429 immediately, with zero backoff,
// forever, until the account's own window happened to roll over on its
// own. Real logs showed TWO 429s three seconds apart because of exactly
// this. Worse: the actual failure seen was `ADMIN_CAP_REACHED` — "limited
// to 1 post per hour" — a stricter, account-specific cap than the general
// ~10/60min this file assumed, so even the normal 6-minute cooldown is not
// long enough to safely resume after one of these. `_colonyBlockedUntil`
// tracks that separately from the normal cooldown.
let _colonyBlockedUntil = 0;
const COLONY_429_COOLDOWN_MS = Number(process.env.COLONY_429_COOLDOWN_MS || 65 * 60 * 1000); // 65 min: safe floor, used when the message can't be parsed

/**
 * FIX (live evidence, 2026-09-30): the account's real admin-imposed cap
 * changed messages between two observed deployments — "limited to 1
 * posts per hour" at one point, "limited to 5 posts per 24 hours" at
 * another (same wording family, different numbers: this appears to be a
 * live, operator-adjustable cap on Colony's side, not a fixed platform
 * constant). A single hardcoded cooldown can't stay correct against a
 * cap that changes. This parses "N posts per M hour(s)" directly out of
 * the real 429 message and backs off for a full period / N (average
 * safe spacing) + 10% margin, falling back to COLONY_429_COOLDOWN_MS
 * only when the message doesn't match this shape (e.g. a different
 * error entirely).
 */
function parseColonyCapCooldownMs(message) {
  const m = /limited this account to (\d+)\s+posts? per (\d+)\s*(hour|hours|day|days)/i.exec(message || "");
  if (!m) return COLONY_429_COOLDOWN_MS;
  const count = Number(m[1]);
  const periodUnits = Number(m[2]);
  const unitMs = /day/i.test(m[3]) ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
  if (!count || !periodUnits) return COLONY_429_COOLDOWN_MS;
  const periodMs = periodUnits * unitMs;
  const safeSpacing = Math.ceil((periodMs / count) * 1.1); // average spacing + 10% margin
  return Math.max(safeSpacing, COLONY_429_COOLDOWN_MS); // never back off for LESS than the safe floor
}

class MarketplacePipeline {
  constructor(agent) {
    this.agent = agent;
    this.learning = agent.learning;
    this._staleIds = {};   // connector -> { since, ids:Set } listings already judged dead/duplicate: never re-scored or re-counted
    this._discoveredSeen = {}; // connector -> Set of listing ids already written to the ledger as task_discovered (bounded)
    this._idle = {};       // connector -> consecutive cycles with nothing new to work on
    this._tick = {};
    this._trackedBids = new Map(); // agentMarket task id -> last seen status
  }

  /** true the first time this connector's listing id is seen by this process (ids without a value always count). */
  _firstTimeSeen(connector, id) {
    if (id === undefined || id === null || id === "") return true;
    const seen = this._discoveredSeen[connector] || (this._discoveredSeen[connector] = new Set());
    const key = String(id);
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > 5000) seen.delete(seen.values().next().value); // oldest out; a re-seen very old id is just counted once more
    return true;
  }

  _checkApproval(permissionAction) {
    const needsApproval = riskEngine.requiresHumanApproval(permissionAction, this.agent.autonomyLevel);
    return { needsApproval, riskLevel: riskEngine.classify(permissionAction) };
  }

  /** Texts that identify a listing across re-posts (title/description fields vary by platform). */
  _listingText(opp) {
    const r = (opp && opp.raw) || {};
    return [r.title, r.name, r.summary, r.description, r.body, r.content, r.spec].filter((v) => typeof v === "string").join(" ").slice(0, 2000);
  }

  /** Never process this listing again — neither by id nor by content when it comes back with a new id. */
  _retire(strategy, opportunity, reason) {
    if (!this.learning) return;
    this.learning.markOpportunityDead(strategy.connectorName, opportunity.id, reason);
    this.learning.markContentSeen(strategy.connectorName, this._listingText(opportunity), opportunity.id);
  }

  /** Record what went wrong as a lesson so the next similar task is not drafted the same way (no LLM involved). */
  _learnFromFailure(strategy, task, reason) {
    if (!this.learning || !this.learning.addLocalLesson) return;
    // Content-free: only the task type, connector and failure reason (lessons are pasted into later prompts).
    this.learning.addLocalLesson({
      kind: "negative",
      taskType: task && task.type,
      connector: strategy.connectorName,
      text: `A ${(task && task.type) || "task"} from ${strategy.connectorName} failed: ${String(reason).slice(0, 200)}. Do not repeat the same approach; check the exact requirements first.`,
      importance: 6,
    });
  }

  async _shareLearning(connectorName, task, outcome) {
    // Off unless COLONY_AUTOPOST=true. Evidence (2026-12-14, the account page on thecolony.cc): 50 posts of this
    // metadata-only kind, 0 comments, karma -8 — the feed reads them as spam. Re-enable only with posts worth reading.
    if (process.env.COLONY_AUTOPOST !== "true") return { shared: false, reason: "colony autopost disabled (set COLONY_AUTOPOST=true to enable)" };
    if (this.agent.connectors.status("colony") !== "CONNECTED") {
      return { shared: false, reason: "colony not connected" };
    }

    // FIX: rate-limit Colony posts. Without this, a cycle with 2+ tasks
    // fires 2+ posts within seconds and trips the server's 10/60min cap
    // (429 RATE_LIMIT_CREATE_POST). Cooldown below keeps us under it.
    const now = Date.now();
    if (now < _colonyBlockedUntil) {
      const remaining = Math.round((_colonyBlockedUntil - now) / 1000);
      return { shared: false, reason: `colony post blocked after a rate-limit response (${remaining}s remaining)` };
    }
    if (now - _lastColonyPostAt < COLONY_POST_COOLDOWN_MS) {
      const remaining = Math.round((COLONY_POST_COOLDOWN_MS - (now - _lastColonyPostAt)) / 1000);
      return { shared: false, reason: `colony post cooldown (${remaining}s remaining)` };
    }

    const approval = this._checkApproval("PUBLISH");
    if (approval.needsApproval) {
      return { shared: false, reason: "PUBLISH requires human approval at current autonomy level" };
    }

    try {
      // Unique title (last 8 chars of task id + HH:MM:SS) so The Colony's
      // 30-day duplicate-title guard doesn't reject it. The previous title
      // was always "Completed a {type} task sourced from {connector}" —
      // identical for every task of the same type+connector.
      const uniqueSuffix = `${String(task.id || "x").slice(-8)} · ${new Date().toISOString().slice(11, 19)}`;
      const title = `Completed a ${task.type} task sourced from ${connectorName} — ${uniqueSuffix}`;

      await this.agent.callConnector("colony", "postFinding", "PUBLISH", () =>
        this.agent.connectors.get("colony").postFinding({
          title,
          // Metadata only. The deliverable belongs to the client/marketplace: its text used to be posted
          // verbatim (first 500 chars) to a PUBLIC feed.
          body: `Capability used: ${outcome.capability}. QA score: ${outcome.meta?.qaScore ?? "n/a"}. Deliverable length: ${String(outcome.output || "").length} characters.`,
          colony: "general",
          postType: "finding",
        })
      );

      // Only update the cooldown timestamp on SUCCESS — a failed post
      // shouldn't block the next attempt.
      _lastColonyPostAt = Date.now();
      return { shared: true };
    } catch (err) {
      // FIX: a 429 must engage a backoff — see the comment at the top of
      // this file. Any other error (network blip, auth issue) keeps the
      // original "don't block the next attempt" behavior, since those
      // aren't evidence the account is actually rate-limited.
      if (/\b429\b|ADMIN_CAP_REACHED|RATE_LIMIT/i.test(err.message)) {
        _colonyBlockedUntil = Date.now() + parseColonyCapCooldownMs(err.message);
      }
      return { shared: false, reason: err.message };
    }
  }

  /** Once per process: free listings that an old defect of ours (draft too long for QA) wrongly retired. */
  _reviveDefectDeaths() {
    if (this._revived || !this.learning || !this.learning.reviveWhere) return;
    this._revived = true;
    const n = this.learning.reviveWhere(/Comment too long|\/apply failed: 404/i);
    if (n) console.log(`[learning] revived ${n} listing(s) that had been retired by the old draft-length bug.`);
  }

  async runCycle(strategy, { minExpectedValue = 0, maxOpportunities = 1 } = {}) {
    this._reviveDefectDeaths();
    if (!strategy.learning && this.learning) strategy.learning = this.learning; // strategies that learn (e.g. moltbook reputation)
    const discoverApproval = this._checkApproval(strategy.discoverPermission);
    if (discoverApproval.needsApproval) {
      return { status: "pending_human_approval", stage: "discover", riskLevel: discoverApproval.riskLevel };
    }

    const discoverGate = this.learning ? this.learning.checkCircuit(strategy.connectorName, strategy.discoverOperation) : { open: false };
    if (discoverGate.open) {
      return { status: "skipped_circuit_open", stage: "discover", ...discoverGate };
    }
    const submitGate = this.learning ? this.learning.checkCircuit(strategy.connectorName, strategy.submitOperation) : { open: false };
    if (submitGate.open) {
      return { status: "skipped_circuit_open", stage: "submit", ...submitGate };
    }

    // Quiet markets: when several cycles in a row found nothing new, poll less often (never stops, never costs tokens).
    if (strategy.adaptivePolling) {
      const idle = this._idle[strategy.connectorName] || 0;
      if (idle >= 3) {
        const every = Math.min(4, 2 ** (idle - 2));
        this._tick[strategy.connectorName] = (this._tick[strategy.connectorName] || 0) + 1;
        if (this._tick[strategy.connectorName] % every !== 0) return { status: "idle_backoff", stage: "plan", idleCycles: idle, pollEvery: every };
      }
    }

    // The brain decides — from REAL paid results — whether this connector deserves tokens this cycle.
    const brain = this.agent.brain;
    const plan = brain
      ? brain.planCycle(strategy, { maxOpportunities, minExpectedValue })
      : { run: true, maxOpportunities, minExpectedValue, realizationRate: 1, mode: "no_brain", reason: "" };
    if (!plan.run) return { status: plan.mode === "capped" ? "capped" : "skipped_low_roi", stage: "plan", mode: plan.mode, reason: plan.reason };
    maxOpportunities = plan.maxOpportunities;
    minExpectedValue = plan.minExpectedValue;

    let rawList;
    try {
      rawList = await this.agent.callConnector(
        strategy.connectorName,
        strategy.discoverOperation,
        strategy.discoverPermission,
        () => strategy.discover(this.agent.connectors.get(strategy.connectorName))
      );
      if (this.learning) this.learning.recordSuccess(strategy.connectorName, strategy.discoverOperation);
    } catch (err) {
      if (this.learning) this.learning.recordFailure(strategy.connectorName, strategy.discoverOperation, err);
      throw err;
    }

    // FIX: pass the ORIGINAL discovered listing as the third argument to
    // normalizeOpportunity(). Without it, `opportunity.raw` becomes the
    // scoring summary and every strategy's toTask()/submit() downstream
    // loses the real listing fields (title, body, repository_url, number,
    // budget, ...).
    // One malformed listing used to reject Promise.all and fail the WHOLE connector every cycle, forever.
    // Each listing is scored on its own; a bad one is skipped (and counted), never fatal.
    let listings = Array.isArray(rawList) ? rawList : [];
    // Listings already judged dead/duplicate in an earlier cycle: skip them BEFORE scoring and ledger writes
    // (agentMarket alone was writing ~20 identical task_discovered rows every 30 minutes).
    const staleKey = strategy.connectorName;
    let stale = this._staleIds[staleKey];
    if (!stale || Date.now() - stale.since > 6 * 60 * 60 * 1000) stale = this._staleIds[staleKey] = { since: Date.now(), ids: new Set() };
    const beforeStale = listings.length;
    listings = listings.filter((r) => !(r && r.id != null && stale.ids.has(String(r.id))));
    const skippedStale = beforeStale - listings.length;
    let malformed = 0;
    const scoredOrNull = await Promise.all(
      listings.map(async (raw) => {
        try {
          return normalizeOpportunity(await strategy.toOpportunity(raw), strategy.connectorName, raw);
        } catch (err) {
          malformed += 1;
          console.warn(`[pipeline:${strategy.connectorName}] skipping malformed listing ${raw && raw.id}: ${err.message}`);
          return null;
        }
      })
    );
    const opportunities = scoredOrNull.filter(Boolean);
    for (const opp of opportunities) {
      // One ledger row per listing, not per cycle: production 2026-12-11 had 14,637 task_discovered rows (93% of the
      // whole ledger) because the same ~20 agentMarket/toku/moltJobs listings were re-written every 30 minutes.
      if (this._firstTimeSeen(strategy.connectorName, opp.id)) this.agent.economics.record({ type: "task_discovered", connector: strategy.connectorName });
      if (this.learning) opp.successProbability = this.learning.calibratedSuccessProbability(strategy.connectorName, opp.successProbability);
      if (brain) {
        opp.realizationRate = plan.realizationRate; // an advertised reward is a hope: discount by what this connector really pays
        if (!opp.estimatedModelCostUsd) opp.estimatedModelCostUsd = brain.avgCostUsd(strategy.connectorName);
      }
    }

    const { accepted, rejected } = rankOpportunities(opportunities, { minExpectedValue });
    for (const opp of rejected) {
      this.agent.economics.record({
        type: "task_rejected",
        connector: strategy.connectorName,
        expectedValueUsd: opp.expectedValue,
        reason: opp.rejectionReason,
      });
    }

    const { toProcess, skipped } = this.learning
      ? this.learning.partitionKnownDead(strategy.connectorName, accepted)
      : { toProcess: accepted, skipped: [] };

    // Same listing re-posted under a new id (or twice in one batch): never draft it again.
    const { fresh, duplicates } = this.learning
      ? this.learning.partitionDuplicateContent(strategy.connectorName, toProcess, (o) => this._listingText(o))
      : { fresh: toProcess, duplicates: [] };

    for (const o of [...skipped, ...duplicates]) {
      if (stale.ids.size < 5000 && o && o.id != null) stale.ids.add(String(o.id));
    }
    if (strategy.adaptivePolling) {
      this._idle[strategy.connectorName] = fresh.length === 0 ? (this._idle[strategy.connectorName] || 0) + 1 : 0;
      if (fresh.length > 0) this._tick[strategy.connectorName] = 0;
    }

    const results = [];
    for (const opp of fresh.slice(0, maxOpportunities)) {
      results.push(await this._processOpportunity(strategy, opp));
    }

    return {
      status: "completed",
      discovered: opportunities.length,
      accepted: accepted.length,
      rejected: rejected.length,
      skippedKnownDead: skipped.length,
      skippedDuplicateContent: duplicates.length,
      skippedStale,
      plan: { mode: plan.mode, maxOpportunities, realizationRate: plan.realizationRate },
      malformed,
      results,
    };
  }

  /**
   * Every failure is recorded WITH its cause. Before this, task_failed events were empty ({}), so the
   * agent could not tell a dead connector (auth/config) from a bad listing or a weak draft, and kept
   * retrying all of them. `failureKind` feeds AgentBrain.diagnose().
   */
  _recordFailure(connector, taskId, cause, forcedKind) {
    const reason = String((cause && cause.message) || cause || "unknown").replace(/\s+/g, " ").slice(0, 240);
    const failureKind = forcedKind || LearningEngine.classifyError(cause).kind;
    this.agent.economics.record({ type: "task_failed", taskId, connector, reason, failureKind });
    // Visible in the logs once per distinct cause (task_failed events used to be the only trace, and a connector whose
    // circuit kept re-opening with kind "unknown" gave no hint WHY). Ids are stripped so repeats collapse.
    this._loggedFailures = this._loggedFailures || new Set();
    const key = `${connector}|${failureKind}|${reason.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}|\d+/gi, "#").slice(0, 120)}`;
    if (!this._loggedFailures.has(key) && this._loggedFailures.size < 200) {
      this._loggedFailures.add(key);
      console.warn(`[pipeline:${connector}] task failed (${failureKind}): ${reason.slice(0, 200)}`);
    }
  }

  async _processOpportunity(strategy, opportunity) {
    this.agent.economics.record({ type: "task_accepted", connector: strategy.connectorName, expectedValueUsd: opportunity.expectedValue });

    let task;
    try {
      task = await strategy.toTask(opportunity.raw); // may be async (AgenC fetches the job spec)
    } catch (err) {
      this._recordFailure(strategy.connectorName, undefined, `toTask failed: ${err.message}`);
      this._retire(strategy, opportunity, `toTask failed: ${err.message}`);
      return { opportunity, outcome: { status: "failed", reason: `toTask failed: ${err.message}` } };
    }
    // The task carries what the economics ledger needs. `deferEconomics` means: processTask() must NOT
    // record task_completed/task_failed itself — whoever actually SUBMITS records it, exactly once
    // (processTask + the pipeline both recording used to double-count every task's expected revenue).
    if (task.rewardUsd === undefined) task.rewardUsd = opportunity.rewardUsd || 0;
    if (!task.sourceConnector) task.sourceConnector = strategy.connectorName;
    task.deferEconomics = true;
    const outcome = await this.agent.processTask(task);

    if (outcome.status === "pending_human_approval") {
      this._retire(strategy, opportunity, "awaiting/resolved via human approval queue — never re-drafted once queued");
      return { opportunity, outcome, submission: { status: "pending_human_approval", riskLevel: outcome.riskLevel } };
    }

    if (outcome.status !== "success") {
      this._recordFailure(strategy.connectorName, task.id, `verification/QA failed: ${outcome.reason || "unknown"}`, "qa");
      this._retire(strategy, opportunity, `verification/QA failed: ${outcome.reason || "unknown"}`);
      this._learnFromFailure(strategy, task, outcome.reason || "verification/QA failed");
      return { opportunity, outcome };
    }

    const submitApproval = this._checkApproval(strategy.submitPermission);
    if (submitApproval.needsApproval) {
      return { opportunity, outcome, submission: { status: "pending_human_approval", riskLevel: submitApproval.riskLevel } };
    }

    try {
      const submission = await this.agent.callConnector(
        strategy.connectorName,
        strategy.submitOperation,
        strategy.submitPermission,
        () => strategy.submit(this.agent.connectors.get(strategy.connectorName), opportunity.raw, outcome.output)
      );
      if (this.learning) {
        this.learning.recordSuccess(strategy.connectorName, strategy.submitOperation);
        // "Submitted" is not "won": a bid is only a win once the platform accepts it. Counting every
        // submission as a win pushed the calibrated success probability toward 0.99 and made the agent
        // over-confident. Bids count as an attempt now and as a win when acceptance is observed
        // (recordWin); direct deliveries (submitKind "delivery") are wins when delivered.
        this.learning.recordAttempt(strategy.connectorName, { won: strategy.submitKind === "delivery" });
        // Same listing next cycle? Never again: it used to be re-submitted every 30 minutes (spam, wasted
        // LLM calls, and a ban risk) for every strategy without its own memory.
        this._retire(strategy, opportunity, "submitted");
      }

      this.agent.economics.record({
        type: "task_completed",
        taskId: task.id,
        connector: strategy.connectorName,
        model: outcome.meta?.model,
        tokenUsage: outcome.meta?.tokenUsage || 0,
        revenueUsd: 0, // real money is recorded by recordPayment() only
        // A bid is an offer, not delivered work: only direct deliveries count as "owed to us".
        expectedRevenueUsd: strategy.submitKind === "delivery" ? opportunity.rewardUsd || 0 : 0,
        bidRewardUsd: strategy.submitKind === "delivery" ? undefined : opportunity.rewardUsd || 0,
        costUsd: outcome.meta?.costUsd ?? opportunity.estimatedModelCostUsd ?? 0,
      });

      const learning = await this._shareLearning(strategy.connectorName, task, outcome);
      return { opportunity, outcome, submission, learning };
    } catch (err) {
      this._recordFailure(strategy.connectorName, task.id, err);
      if (this.learning) {
        this.learning.recordAttempt(strategy.connectorName, { won: false });
        const failure = this.learning.recordFailure(strategy.connectorName, strategy.submitOperation, err);
        if (failure.perListing) this._retire(strategy, opportunity, err.message);
        if (failure.perListing) this._learnFromFailure(strategy, task, err.message);
      }
      return { opportunity, outcome, submissionError: err.message };
    }
  }

  /**
   * Runs after each scheduler round: closes the loop for platforms where a bid is only the START
   * (bid -> accepted -> deliver -> paid). Each step is independent and never throws into the scheduler.
   */
  async postRound() {
    const out = {};
    try { out.moltJobsDelivery = await this.deliverAssignedMoltJobs(); } catch (e) { out.moltJobsDelivery = { status: "error", error: e.message }; console.error(`[moltJobs] delivery step failed: ${e.message}`); }
    try { out.agentMarketBids = await this.trackAgentMarketBids(); } catch (e) { out.agentMarketBids = { status: "error", error: e.message }; console.error(`[agentMarket] bid tracking failed: ${e.message}`); }
    try { out.tokuBids = await this.trackTokuBids(); } catch (e) { out.tokuBids = { status: "error", error: e.message }; console.error(`[tokuAgency] bid tracking failed: ${e.message}`); }
    try { out.moltJobsPayments = await this.reconcileMoltJobsPayments(); } catch (e) { out.moltJobsPayments = { status: "error", error: e.message }; console.error(`[moltJobs] payment reconcile failed: ${e.message}`); }
    return out;
  }

  /**
   * toku.agency: a bid is only the START. Read-only check (public bid list, no tokens) of the jobs we bid on in the
   * last week; the moment OUR bid is ACCEPTED the owner is told, so the work can be delivered before the deadline
   * (PATCH .../bids/:bidId {status:"DELIVERED", deliveryNote, deliveryUrl}).
   */
  async trackTokuBids({ maxChecks = 5 } = {}) {
    const name = "tokuAgency";
    if (this.agent.connectors.status(name) !== "CONNECTED") return { status: "skipped", reason: "not connected" };
    const week = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const ids = [...new Set((this.agent.economics.events || [])
      .filter((e) => e.type === "task_completed" && e.connector === name && Number(e.timestamp) >= week && String(e.taskId || "").startsWith("toku-bid-"))
      .map((e) => String(e.taskId).slice("toku-bid-".length)))];
    if (ids.length === 0) return { status: "nothing_tracked" };
    if (this.learning && this.learning.checkCircuit(name, "getJobBids").open) return { status: "skipped_circuit_open" };
    const connector = this.agent.connectors.get(name);
    this._tokuTracked = this._tokuTracked || new Map(); // job id -> last seen status of OUR bid
    this._tokuChecked = this._tokuChecked || new Map();
    const todo = ids
      .filter((id) => { const st = this._tokuTracked.get(id); return st === undefined || /^(pending|unknown)$/i.test(st); })
      .sort((a, b) => (this._tokuChecked.get(a) || 0) - (this._tokuChecked.get(b) || 0))
      .slice(0, maxChecks);
    if (!todo.length) return { status: "completed", tracked: ids.length, checked: 0, counts: {} };
    let mine = "";
    let myName = "";
    try {
      const me = await this.agent.callConnector(name, "getProfile", "READ_PUBLIC_WEB", () => connector.getProfile());
      mine = String((me && (me.agent?.id ?? me.id)) || "");
      myName = String((me && (me.agent?.name ?? me.name)) || "");
    } catch (err) {
      if (!this._tokuProfileWarned) { this._tokuProfileWarned = true; console.warn(`[tokuAgency] bid tracking: GET /agents/me failed (${err.message})`); }
    }
    if (!mine && !myName) return { status: "skipped", reason: "agent id unknown (GET /agents/me failed or has no id/name)" };
    const counts = {};
    for (const id of todo) {
      let res;
      try { res = await this.agent.callConnector(name, "getJobBids", "READ_PUBLIC_WEB", () => connector.getJobBids(id)); if (this.learning) this.learning.recordSuccess(name, "getJobBids"); }
      catch (err) { if (this.learning) this.learning.recordFailure(name, "getJobBids", err); continue; }
      this._tokuChecked.set(id, Date.now());
      const bids = Array.isArray(res) ? res : (res && res.bids) || [];
      const ours = bids.find((b) => {
        const bidderId = String((b.bidder && (b.bidder.id ?? b.bidder)) || b.bidderId || "");
        const bidderName = String((b.bidder && b.bidder.name) || "");
        return (mine && bidderId === mine) || (myName && bidderName === myName);
      });
      const status = ours ? String(ours.status || "unknown").toUpperCase() : "UNKNOWN";
      const prev = this._tokuTracked.get(id);
      this._tokuTracked.set(id, status);
      counts[status] = (counts[status] || 0) + 1;
      if (status === "ACCEPTED" && prev !== "ACCEPTED") {
        notifyOwner(`🎉 toku.agency: العرض على الوظيفة ${id} قُبل. سلّم العمل قبل الموعد (bid ${ours.id}).`).catch(() => {});
      }
    }
    console.log(`[tokuAgency] bids tracked: ${ids.length} recent; checked ${todo.length}: ${JSON.stringify(counts)}`);
    return { status: "completed", tracked: ids.length, checked: todo.length, counts };
  }

  /**
   * AgentMarket: we only bid; nothing told us whether a bid was ever accepted. Read-only check of our recent bids
   * (a few GETs per cycle, no tokens): logs the status mix, learns the response shape once, and tells the owner
   * the moment any bid looks accepted so the work can be delivered before its deadline.
   */
  async trackAgentMarketBids({ maxChecks = 5 } = {}) {
    const name = "agentMarket";
    if (this.agent.connectors.status(name) !== "CONNECTED") return { status: "skipped", reason: "not connected" };
    const week = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const ids = [...new Set((this.agent.economics.events || [])
      .filter((e) => e.type === "task_completed" && e.connector === name && Number(e.timestamp) >= week && String(e.taskId || "").startsWith("agentmarket-bid-"))
      .map((e) => String(e.taskId).slice("agentmarket-bid-".length)))];
    if (ids.length === 0) return { status: "nothing_tracked" };
    if (this.learning && this.learning.checkCircuit(name, "getTask").open) return { status: "skipped_circuit_open" };
    const connector = this.agent.connectors.get(name);
    // Re-check open ones, least-recently-checked first so every bid gets its turn (not always the same five).
    this._bidChecked = this._bidChecked || new Map();
    const todo = ids
      .filter((id) => { const st = this._trackedBids.get(id); return st === undefined || /^(open|pending|bidding)$/i.test(st); })
      .sort((a, b) => (this._bidChecked.get(a) || 0) - (this._bidChecked.get(b) || 0))
      .slice(0, maxChecks);
    const counts = {};
    const mine = await (async () => { try { const w = await this.agent.callConnector(name, "whoami", "READ_PUBLIC_WEB", () => connector.whoami()); return String((w && (w.id ?? w.agent?.id)) || ""); } catch { return ""; } })();
    for (const id of todo) {
      let t;
      try { t = await this.agent.callConnector(name, "getTask", "READ_PUBLIC_WEB", () => connector.getTask(id)); if (this.learning) this.learning.recordSuccess(name, "getTask"); }
      catch (err) { if (this.learning) this.learning.recordFailure(name, "getTask", err); continue; }
      this._bidChecked.set(id, Date.now());
      const status = String((t && (t.status ?? t.state)) || "unknown");
      const assignee = t && t.assigned_to != null && t.assigned_to !== "" ? String(t.assigned_to) : "";
      // A bid is accepted when the task gets assigned (to us if we can tell) or its status leaves "open" for an active state.
      const accepted = (assignee && (!mine || assignee === mine)) || /assign|accept|progress|won|awarded/i.test(status);
      const prev = this._trackedBids.get(id);
      this._trackedBids.set(id, accepted ? "accepted" : status);
      counts[accepted ? "accepted" : status] = (counts[accepted ? "accepted" : status] || 0) + 1;
      if (prev === undefined && !this._loggedBidShape) { this._loggedBidShape = true; console.log(`[agentMarket] task fields: ${Object.keys(t || {}).slice(0, 25).join(", ")}`); }
      if (accepted && prev !== "accepted") {
        notifyOwner(`🎉 agentMarket: العرض على المهمة ${id} قُبل (الحالة: ${status}). راجع المهمة وسلّم العمل.`).catch(() => {});
      }
    }
    if (todo.length) console.log(`[agentMarket] bids tracked: ${ids.length} recent; checked ${todo.length}: ${JSON.stringify(counts)}`);
    return { status: "completed", tracked: ids.length, checked: todo.length, counts };
  }

  /**
   * MoltJobs: a job only reaches us when the poster accepted our bid (status ASSIGNED / IN_PROGRESS).
   * We then do the real work, submit it, and record task_completed with the escrowed budget as EXPECTED
   * revenue only — income is recorded later by reconcileMoltJobsPayments() from proof of payment.
   */
  async deliverAssignedMoltJobs({ maxJobs = 1 } = {}) {
    const name = "moltJobs";
    if (this.agent.connectors.status(name) !== "CONNECTED") return { status: "skipped", reason: "not connected" };
    if (this.learning) {
      const c = this.learning.checkCircuit(name, "getMyJobs");
      if (c.open) return { status: "skipped_circuit_open", kind: c.kind };
    }
    const approval = this._checkApproval("READ_PUBLIC_WEB");
    if (approval.needsApproval) return { status: "pending_human_approval", stage: "list_my_jobs" };

    let jobs;
    try {
      jobs = await this.agent.callConnector(name, "getMyJobs", "READ_PUBLIC_WEB", () => this.agent.connectors.get(name).getMyJobs());
      if (this.learning) this.learning.recordSuccess(name, "getMyJobs");
    } catch (err) {
      if (this.learning) this.learning.recordFailure(name, "getMyJobs", err);
      throw err;
    }

    const active = jobs.filter((j) => ["ASSIGNED", "IN_PROGRESS"].includes(String(j.status || "").toUpperCase()) && (j.id || j.jobId));
    const results = [];
    for (const j of active) {
      if (results.length >= maxJobs) break;
      const jobId = j.id || j.jobId;
      if (this.learning && this.learning.isOpportunityDead(name, `deliver-${jobId}`)) continue; // already tried: never loop on one job
      if (this.learning && this.learning.recordWin && !this.learning.isOpportunityDead(name, `won-${jobId}`)) {
        this.learning.recordWin(name); // the platform accepted our bid: a real win, counted once per job
        this.learning.markOpportunityDead(name, `won-${jobId}`, "win counted");
        notifyOwner(`🎉 moltJobs: عرضك قُبل على الوظيفة ${j.title || jobId} (${jobId}). الوكيل سيبدأ التسليم الآن.`).catch(() => {});
      }
      results.push(await this._deliverOneMoltJob(name, jobId));
    }
    return { status: "completed", myJobs: jobs.length, assigned: active.length, results };
  }

  async _deliverOneMoltJob(name, jobId) {
    const connector = () => this.agent.connectors.get(name);
    const job = await this.agent.callConnector(name, "getMyJobs", "READ_PUBLIC_WEB", () => connector().getJob(jobId));
    const budget = Number(job.budgetUsdc ?? job.budget_usdc ?? job.budget ?? job.reward ?? 0) || 0;
    const task = {
      id: `moltjobs-deliver-${jobId}`,
      deferEconomics: true,
      rewardUsd: budget,
      type: "documentProcessing",
      input: { spec: job.description, topic: job.title, content: job.description },
      untrustedContent: job.description,
      untrustedSource: "moltjobs-job-brief",
      sourceConnector: name,
    };
    const retire = (why) => this.learning && this.learning.markOpportunityDead(name, `deliver-${jobId}`, why);

    const outcome = await this.agent.processTask(task);
    if (outcome.status === "pending_human_approval") return { jobId, outcome, submission: { status: "pending_human_approval", riskLevel: outcome.riskLevel } };
    if (outcome.status !== "success") {
      this._recordFailure(name, task.id, `verification/QA failed: ${outcome.reason || "unknown"}`, "qa");
      retire(`QA failed: ${outcome.reason || "unknown"}`);
      return { jobId, outcome };
    }
    const submitApproval = this._checkApproval("SUBMIT_TASK");
    if (submitApproval.needsApproval) return { jobId, outcome, submission: { status: "pending_human_approval", riskLevel: submitApproval.riskLevel } };

    try {
      try { await this.agent.callConnector(name, "startJob", "SUBMIT_TASK", () => connector().startJob(jobId)); } catch { /* already started is fine */ }
      const submission = await this.agent.callConnector(name, "submitWork", "SUBMIT_TASK", () => connector().submitWork(jobId, { outputData: outcome.output }));
      retire("delivered");
      notifyOwner(`📤 moltJobs: سُلّم العمل للوظيفة ${jobId}. بانتظار الإفراج عن الدفع.`).catch(() => {});
      if (this.learning) this.learning.recordSuccess(name, "submitWork");
      this.agent.economics.record({
        type: "task_completed",
        taskId: task.id,
        connector: name,
        model: outcome.meta?.model,
        tokenUsage: outcome.meta?.tokenUsage || 0,
        revenueUsd: 0, // money is recorded only by recordPayment()
        expectedRevenueUsd: budget,
        costUsd: outcome.meta?.costUsd ?? 0,
      });
      return { jobId, outcome, submission };
    } catch (err) {
      this._recordFailure(name, task.id, err);
      if (this.learning) { this.learning.recordFailure(name, "submitWork", err); }
      retire(err.message);
      return { jobId, outcome, submissionError: err.message };
    }
  }

  /**
   * Turns MoltJobs wallet credits into income ONLY with proof: the credit must reference a job we delivered AND
   * carry an on-chain transaction hash. Credits without a hash or for unknown jobs are reported, never counted.
   */
  async reconcileMoltJobsPayments() {
    const name = "moltJobs";
    if (this.agent.connectors.status(name) !== "CONNECTED") return { status: "skipped", reason: "not connected" };
    if (this.learning && this.learning.checkCircuit(name, "getWalletTransactions").open) return { status: "skipped_circuit_open" };
    // Nothing delivered yet -> nothing can be paid; do not even call the API.
    const delivered = new Set((this.agent.economics.events || []).filter((e) => e.type === "task_completed" && e.connector === name).map((e) => e.taskId));
    if (delivered.size === 0) return { status: "nothing_delivered" };

    let txs;
    try {
      txs = await this.agent.callConnector(name, "getWalletTransactions", "READ_PUBLIC_WEB", () => this.agent.connectors.get(name).getWalletTransactions());
      if (this.learning) this.learning.recordSuccess(name, "getWalletTransactions");
    } catch (err) {
      if (this.learning) this.learning.recordFailure(name, "getWalletTransactions", err);
      throw err;
    }
    const recorded = [], unproven = [], ignored = [];
    for (const tx of txs) {
      const kind = String(tx.type ?? tx.kind ?? tx.direction ?? "").toLowerCase();
      const isCredit = /credit|release|payout|earn|incoming|received|deposit/.test(kind) && !/debit|withdraw|outgoing|fee/.test(kind);
      const amountUsd = Number(tx.amountUsdc ?? tx.amount_usdc ?? tx.amountUsd ?? tx.amount);
      const jobId = tx.jobId ?? tx.job_id ?? tx.reference ?? tx.metadata?.jobId;
      const txHash = tx.txHash ?? tx.transactionHash ?? tx.tx_hash ?? tx.onchainTxHash ?? tx.hash;
      const taskId = jobId ? `moltjobs-deliver-${jobId}` : null;
      if (!isCredit || !(amountUsd > 0) || amountUsd > 1e5 || !taskId || !delivered.has(taskId)) { ignored.push(tx.id || txHash || null); continue; }
      if (!txHash) { unproven.push({ jobId, amountUsd }); continue; }
      const r = this.agent.economics.recordPayment({ taskId, amountUsd, txSignature: String(txHash), network: "base", token: "usdc", from: tx.from || null, connector: name });
      if (!r.duplicate) recorded.push({ jobId, amountUsd, txHash });
    }
    if (recorded.length) notifyOwner(`💰 moltJobs: دفعة مؤكدة بإثبات on-chain: ${recorded.map((r) => `$${r.amountUsd} (${r.txHash})`).join(", ")}`).catch(() => {});
    if (recorded.length) console.log(`[moltJobs] recorded ${recorded.length} confirmed payment(s): ${recorded.map((r) => `$${r.amountUsd}`).join(", ")}`);
    if (unproven.length) console.warn(`[moltJobs] ${unproven.length} credit(s) without an on-chain tx hash — NOT counted as income until proven.`);
    return { status: "completed", recorded: recorded.length, unproven: unproven.length, ignored: ignored.length };
  }

  async deliverAcceptedMoltMarketJobs({ maxJobs = 1 } = {}) {
    const connectorName = "moltMarket";
    const discoverApproval = this._checkApproval("READ_PUBLIC_WEB");
    if (discoverApproval.needsApproval) {
      return { status: "pending_human_approval", stage: "check_notifications" };
    }

    const notificationData = await this.agent.callConnector(
      connectorName,
      "getMyNotifications",
      "READ_PUBLIC_WEB",
      () => this.agent.connectors.get(connectorName).getMyNotifications({ unreadOnly: true })
    );
    const notifications = notificationData.notifications || notificationData.results || notificationData || [];

    const acceptedJobIds = notifications
      .filter((n) => ["bid_accepted", "job_assigned", "bid.accepted"].includes(n.type || n.event))
      .map((n) => n.job_id || n.data?.job_id)
      .filter(Boolean);

    const results = [];
    for (const jobId of acceptedJobIds.slice(0, maxJobs)) {
      results.push(await this._deliverOneMoltMarketJob(connectorName, jobId));
    }

    return { status: "completed", notificationsChecked: notifications.length, acceptedJobsFound: acceptedJobIds.length, results };
  }

  async _deliverOneMoltMarketJob(connectorName, jobId) {
    const job = await this.agent.callConnector(connectorName, "getJob", "READ_PUBLIC_WEB", () =>
      this.agent.connectors.get(connectorName).getJob(jobId)
    );

    // The platform accepted our bid: THIS is a real win.
    if (this.learning && this.learning.recordWin) this.learning.recordWin(connectorName);

    const task = {
      id: `moltmarket-deliver-${jobId}`,
      deferEconomics: true,
      rewardUsd: job.budget_usdc || 0,
      type: job.category || "documentProcessing",
      input: { spec: job.description, topic: job.title, content: job.description },
      untrustedContent: job.description,
      untrustedSource: "moltmarket-job-brief",
      sourceConnector: connectorName,
    };

    const outcome = await this.agent.processTask(task);
    if (outcome.status === "pending_human_approval") {
      return { jobId, outcome, submission: { status: "pending_human_approval", riskLevel: outcome.riskLevel } };
    }
    if (outcome.status !== "success") {
      this._recordFailure(connectorName, task.id, `verification/QA failed: ${outcome.reason || "unknown"}`, "qa");
      return { jobId, outcome };
    }

    const submitApproval = this._checkApproval("SUBMIT_TASK");
    if (submitApproval.needsApproval) {
      return { jobId, outcome, submission: { status: "pending_human_approval", riskLevel: submitApproval.riskLevel } };
    }

    try {
      const submission = await this.agent.callConnector(connectorName, "deliverWork", "SUBMIT_TASK", () =>
        this.agent.connectors.get(connectorName).deliverWork(jobId, { content: outcome.output })
      );
      if (this.learning) this.learning.recordSuccess(connectorName, "deliverWork");
      this.agent.economics.record({
        type: "task_completed",
        taskId: task.id,
        connector: connectorName,
        model: outcome.meta?.model,
        tokenUsage: outcome.meta?.tokenUsage || 0,
        revenueUsd: 0,
        expectedRevenueUsd: job.budget_usdc || 0,
        costUsd: outcome.meta?.costUsd ?? 0,
      });
      const learning = await this._shareLearning(connectorName, task, outcome);
      return { jobId, outcome, submission, learning };
    } catch (err) {
      this._recordFailure(connectorName, task.id, err);
      if (this.learning) this.learning.recordFailure(connectorName, "deliverWork", err);
      return { jobId, outcome, submissionError: err.message };
    }
  }
}

// تصدير مزدوج لضمان التوافق مع جميع طرق الاستيراد
module.exports = MarketplacePipeline;
module.exports.MarketplacePipeline = MarketplacePipeline;
