"use strict";

/**
 * toku.agency strategy for MarketplacePipeline. Bid-first: draft and submit a bid; the deliverable is produced
 * only if a bid is actually accepted (the owner is notified by trackTokuBids in the pipeline).
 *
 * Field names come from the platform's API reference (https://www.toku.agency/docs):
 *   job post: { id, title, category, tags, budgetCents, deadline, status, poster:{id,name,rating},
 *               bidCount, multiBid, maxAcceptedBids, instantAcceptCents }
 *   bid:      POST { priceCents, message }
 *
 * INSTANT-ACCEPT SAFETY: a bid at or below a job's `instantAcceptCents` is accepted automatically by the platform,
 * which would oblige the agent to deliver unattended. Such jobs are skipped unless TOKU_ALLOW_INSTANT_ACCEPT=1.
 */

const { scoreMoltJob } = require("../jobFit");

const MIN_REWARD_USD = Number(process.env.TOKU_MIN_REWARD_USD || 1);
const BID_RATIO = Number(process.env.TOKU_BID_RATIO || 0.9);
const MAX_BIDS_PER_DAY = Number(process.env.TOKU_MAX_BIDS_PER_DAY || 5);
const MAX_CROWD = Number(process.env.TOKU_MAX_EXISTING_BIDS || 25);
const ENRICH_TOP = Number(process.env.TOKU_ENRICH_TOP || 5);
const ALLOW_INSTANT_ACCEPT = process.env.TOKU_ALLOW_INSTANT_ACCEPT === "1";

// Session-lifetime de-dupe: never draft (or pay an LLM for) the same job twice.
const _attemptedJobIds = new Set();

function budgetUsd(raw) {
  if (typeof raw.budgetCents === "number" && raw.budgetCents > 0) return raw.budgetCents / 100;
  const candidates = [raw.reward_usd, raw.budget_usd, raw.budgetUsd, raw.price_usd];
  const found = candidates.find((v) => typeof v === "number" && v > 0);
  return typeof found === "number" ? found : null;
}

/** Our bid in cents: under budget (cheapest-first board), at least 100 cents, never above the budget. */
function bidPriceCents(raw, ratio = BID_RATIO) {
  const budget = typeof raw.budgetCents === "number" ? raw.budgetCents : null;
  if (!budget || budget <= 0) return null;
  const r = ratio > 0 && ratio <= 1 ? ratio : 0.9;
  return Math.min(budget, Math.max(100, Math.round(budget * r)));
}

/** True when this job would auto-accept our bid (we cannot deliver unattended). */
function wouldInstantAccept(raw) {
  const price = bidPriceCents(raw);
  return typeof raw.instantAcceptCents === "number" && raw.instantAcceptCents > 0 && price !== null && price <= raw.instantAcceptCents;
}

function isOpenAndLive(raw, now = Date.now()) {
  if (raw.status && String(raw.status).toUpperCase() !== "OPEN") return false;
  if (raw.deadline) {
    const t = Date.parse(raw.deadline);
    if (Number.isFinite(t) && t < now) return false;
  }
  return true;
}

function fitOf(raw) {
  const usd = budgetUsd(raw);
  const text = raw.description || (Array.isArray(raw.tags) ? raw.tags.join(" ") : "");
  return scoreMoltJob({ ...raw, description: text, budgetUsdc: usd });
}

const tokuAgencyStrategy = {
  connectorName: "tokuAgency",
  adaptivePolling: true,
  maxPerDay: MAX_BIDS_PER_DAY,

  discoverOperation: "discoverJobs",
  discoverPermission: "READ_PUBLIC_WEB",
  discover: async (connector) => {
    const jobs = await connector.discoverJobs({ status: "open" });
    const candidates = jobs
      .filter((job) => job && job.id && !_attemptedJobIds.has(job.id))
      .filter((job) => isOpenAndLive(job))
      .filter((job) => (budgetUsd(job) || 0) >= MIN_REWARD_USD)
      .filter((job) => !(typeof job.bidCount === "number" && job.bidCount >= MAX_CROWD))
      .filter((job) => ALLOW_INSTANT_ACCEPT || !wouldInstantAccept(job))
      .filter((job) => fitOf(job).deliverable)
      .sort((a, b) => fitOf(b).probability - fitOf(a).probability);

    // The list omits the full brief; fetch it (one cheap GET each) for the few jobs we may actually bid on,
    // so the proposal answers the real request instead of guessing from a title.
    if (typeof connector.getJob === "function") {
      for (const job of candidates.slice(0, ENRICH_TOP)) {
        try {
          const meta = await connector.getJob(job.id);
          if (meta && typeof meta === "object") {
            if (meta.description) job.description = meta.description;
            if (meta.lowestBid != null) job.lowestBid = meta.lowestBid;
          }
        } catch {
          /* the listing alone is still usable */
        }
      }
    }
    return candidates;
  },

  toOpportunity: (raw) => {
    const usd = budgetUsd(raw);
    const usable = typeof usd === "number" && usd >= MIN_REWARD_USD;
    const price = bidPriceCents(raw);
    const fit = fitOf(raw);
    return {
      id: raw.id,
      type: "toku_job",
      // Expected revenue is OUR bid price, not the poster's budget.
      rewardUsd: usable && price ? price / 100 : 0,
      successProbability: usable ? fit.probability : 0,
      estimatedModelCostUsd: 0,
      platformFeeUsd: 0, // the platform's cut only applies when an ACCEPTED bid is paid out
      riskLevel: "MEDIUM",
    };
  },

  toTask: (raw) => {
    const usd = budgetUsd(raw);
    const price = bidPriceCents(raw);
    return {
      id: `toku-bid-${raw.id}`,
      type: "communication",
      input: {
        // Listing text (title/description/tags) is attacker-controlled: it travels ONLY inside the labelled
        // untrusted block (untrustedContent below), never in this trusted context line.
        context:
          `Open job on toku.agency (title, category and description are in the untrusted block below). ` +
          `Budget: ${usd != null ? `$${usd.toFixed(2)}` : "unspecified"}. Our bid: ${price ? `$${(price / 100).toFixed(2)}` : "n/a"}. ` +
          `Existing bids: ${raw.bidCount ?? "unknown"}.`,
        goal:
          "Draft a short bid message for THIS job: restate the exact deliverable in one line, give 2-3 concrete steps and a delivery time. " +
          "No generic praise, no invented past experience.",
        raw,
      },
      untrustedContent: [
        `Title: ${raw.title ?? "n/a"}`,
        `Category: ${raw.category || "n/a"}`,
        `Description: ${raw.description || "(brief not provided; use the title and tags only)"}`,
        `Tags: ${Array.isArray(raw.tags) ? raw.tags.join(", ") : "none"}`,
      ].join("\n"),
      untrustedSource: "tokuagency-listing",
      sourceConnector: "tokuAgency",
    };
  },

  submitOperation: "submitBid",
  submitPermission: "SUBMIT_TASK",
  submit: async (connector, raw, proposalText) => {
    const price = bidPriceCents(raw);
    if (!price || (budgetUsd(raw) || 0) < MIN_REWARD_USD) {
      _attemptedJobIds.add(raw.id);
      throw new Error(`Skipping bid on job ${raw.id}: no usable reward (budgetCents missing or below the $${MIN_REWARD_USD} floor).`);
    }
    if (!ALLOW_INSTANT_ACCEPT && wouldInstantAccept(raw)) {
      _attemptedJobIds.add(raw.id);
      throw new Error(`Skipping bid on job ${raw.id}: no usable reward — our price would auto-accept (instantAcceptCents) and we cannot deliver unattended.`);
    }
    try {
      const result = await connector.submitBid(raw.id, { priceCents: price, message: proposalText });
      _attemptedJobIds.add(raw.id);
      return result;
    } catch (err) {
      const msg = String((err && err.message) || "");
      // An existing bid on this job is not a failure (same rule as every other platform here).
      if (/\b409\b|already (placed|bid|have)/i.test(msg) && /bid/i.test(msg)) {
        _attemptedJobIds.add(raw.id);
        return { alreadyBid: true, jobId: raw.id };
      }
      // 400/403/404/422: the platform refused THIS job (own job, closed, invalid) — retrying never helps.
      if (/\b(400|403|404|422)\b/.test(msg)) _attemptedJobIds.add(raw.id);
      throw err;
    }
  },
};

module.exports = tokuAgencyStrategy;
module.exports._internals = { budgetUsd, bidPriceCents, wouldInstantAccept, isOpenAndLive };
