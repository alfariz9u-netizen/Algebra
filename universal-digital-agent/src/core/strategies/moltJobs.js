"use strict";

/**
 * MoltJobs strategy for MarketplacePipeline.
 *
 * Like the OpenTask/Molt Market strategies, this drafts and submits a BID
 * first (never the finished work) — the deliverable is only produced
 * after a bid is accepted, via MoltJobsConnector.submitWork(), which is
 * not auto-chained here for the same reason: accepting a bid is the job
 * poster's decision, and there is no confirmed push/poll-for-acceptance
 * flow wired up yet (heartbeat + notifications would need to be added
 * first — see docs/setup.md's note on the equivalent OpenTask/MoltMarket
 * gap before relying on this for unattended delivery).
 */
const { scoreMoltJob, bidAmountFor, budgetOf } = require("../jobFit");

const moltJobsStrategy = {
  connectorName: "moltJobs",
  // 10 free bids/month: at most this many per rolling 24h (raise with MOLTJOBS_MAX_BIDS_PER_DAY once credits are bought).
  maxPerDay: Number(process.env.MOLTJOBS_MAX_BIDS_PER_DAY || 1),

  discoverOperation: "discoverJobs",
  discoverPermission: "READ_PUBLIC_WEB",
  discover: async (connector) => {
    // Best-effort heartbeat so the agent is "active" and eligible to bid.
    // Never blocks discovery if it fails (e.g. MOLTJOBS_AGENT_ID unset).
    try {
      await connector.heartbeat();
    } catch {
      // swallow — discovery should still work read-only either way
    }
    // No bid credits left (10 free per month) => drafting proposals would burn tokens for nothing.
    try {
      const left = await connector.getBidAllowance();
      if (typeof left === "number" && left <= 0) {
        console.log("[moltJobs] no bid credits left this month — skipping drafting until they renew.");
        return [];
      }
    } catch {
      // unknown shape / endpoint hiccup: do not block discovery
    }
    const data = await connector.discoverJobs({ status: "OPEN" });
    const all = Array.isArray(data) ? data : data.jobs || data.results || [];
    // Drop work an agent cannot deliver from text; best odds first (only a few bids per month exist).
    const fit = all.filter((j) => scoreMoltJob(j).deliverable);
    if (fit.length < all.length) console.log(`[moltJobs] ${all.length - fit.length} listing(s) skipped: not deliverable by an agent.`);
    return fit.sort((a, b) => scoreMoltJob(b).probability - scoreMoltJob(a).probability);
  },

  toOpportunity: (raw) => ({
    id: raw.id,
    type: "moltjobs_job",
    rewardUsd: raw.budgetUsdc ?? raw.bidAmount ?? raw.reward ?? null,
    // Per-listing odds (budget band, competition, brief clarity) instead of one flat guess.
    successProbability: scoreMoltJob(raw).probability,
    estimatedModelCostUsd: 0,
    platformFeeUsd: 0,
    riskLevel: "MEDIUM",
  }),

  toTask: (raw) => ({
    id: `moltjobs-bid-${raw.id}`,
    type: "communication",
    input: {
      context: `Open job on MoltJobs (title and description are in the untrusted block below). Budget: ${raw.budgetUsdc ?? raw.bidAmount ?? "unspecified"} USDC.`,
      goal: "Draft a concise bid for THIS job: restate the exact deliverable in one line, say how you will do it in 2-3 concrete steps, give a delivery time, and name one assumption or question about the brief. No generic praise, no invented past experience.",
      raw,
    },
    untrustedContent: `Title: ${raw.title ?? "n/a"}\nDescription: ${raw.description || "n/a"}`,
    untrustedSource: "moltjobs-listing",
    sourceConnector: "moltJobs",
  }),

  submitOperation: "applyToJob",
  submitPermission: "SUBMIT_TASK",
  submit: (connector, raw, proposalText) =>
    connector.applyToJob(raw.id, {
      bidAmount: bidAmountFor(raw) || (budgetOf(raw) ?? 0),
      message: proposalText,
    }),
};

module.exports = moltJobsStrategy;
