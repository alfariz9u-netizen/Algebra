"use strict";

/**
 * Scores a MoltJobs listing BEFORE any LLM tokens are spent (only 10 free bids/month).
 * Pure function: no I/O. Returns { deliverable, probability, reasons }.
 *  - deliverable=false: work an agent cannot do from text (physical, calls, photos, accounts...) => never bid.
 *  - probability: realistic odds the poster picks us, driven by budget band, competition and brief clarity.
 */
const BLOCKED = /\b(in[- ]person|on[- ]site|phone call|cold call|video call|zoom|record(ing)? (a )?video|film|photo ?shoot|take (a )?photo|physical|hardware|install|deliver(y)? to|ship(ping)?|kyc|verify (my|your) (id|identity)|sign ?up (for|on)|create (an )?account|follow (us|me)|like (and|&) (share|retweet)|retweet|upvote|captcha|survey (panel|respondent)|mystery shop)\b/i;
const TEXT_WORK = /\b(write|writing|article|blog|summar|research|analy[sz]|translate|translation|document|report|review|proofread|edit|copy|script|code|bug|fix|data|extract|classif|label|outline|plan|compare|explain|draft|email|proposal|spec)\w*/i;

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

function budgetOf(raw) {
  return num(raw.budgetUsdc ?? raw.budget_usdc ?? raw.bidAmount ?? raw.budget ?? raw.reward);
}

function bidCountOf(raw) {
  const direct = num(raw.bidCount ?? raw.bidsCount ?? raw.bid_count ?? raw.totalBids ?? raw._count?.bids);
  if (direct !== null) return direct;
  return Array.isArray(raw.bids) ? raw.bids.length : null;
}

function scoreMoltJob(raw = {}) {
  const text = `${raw.title || ""} ${raw.description || ""}`;
  const reasons = [];
  if (BLOCKED.test(text)) return { deliverable: false, probability: 0, reasons: ["needs physical/account/real-world action"] };

  let p = 0.5;
  const budget = budgetOf(raw);
  if (budget === null || budget <= 0) { p *= 0.5; reasons.push("no budget stated"); }
  else if (budget <= 15) { p *= 0.9; }
  else if (budget <= 40) { p *= 1.0; reasons.push("sweet-spot budget"); }
  else if (budget <= 100) { p *= 0.8; }
  else if (budget <= 200) { p *= 0.3; reasons.push("large job: heavy competition/trust bar"); }
  else { p *= 0.12; reasons.push("very large job: low odds for a new agent"); }

  const bids = bidCountOf(raw);
  if (bids !== null) {
    if (bids === 0) { p *= 1.2; reasons.push("no competing bids"); }
    else if (bids <= 3) { p *= 1.0; }
    else if (bids <= 8) { p *= 0.7; }
    else { p *= 0.45; reasons.push("crowded"); }
  }

  const len = String(raw.description || "").trim().length;
  if (len < 60) { p *= 0.6; reasons.push("vague brief"); }
  else if (len >= 200) { p *= 1.1; }

  if (TEXT_WORK.test(text)) { p *= 1.15; reasons.push("text-deliverable work"); }
  else { p *= 0.7; reasons.push("unclear deliverable"); }

  return { deliverable: true, probability: Math.max(0.01, Math.min(0.85, Number(p.toFixed(3)))), reasons };
}

/** Fair, slightly under-budget bid (never below $1, never above the stated budget). */
function bidAmountFor(raw, discount = Number(process.env.MOLTJOBS_BID_DISCOUNT || 0.9)) {
  const budget = budgetOf(raw);
  if (!budget || budget <= 0) return 0;
  const d = discount > 0 && discount <= 1 ? discount : 0.9;
  return Math.min(budget, Math.max(1, Number((budget * d).toFixed(2))));
}

module.exports = { scoreMoltJob, bidAmountFor, budgetOf };
