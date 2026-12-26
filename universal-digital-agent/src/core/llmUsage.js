"use strict";

/**
 * Lesson A4, step 1: MEASURE before rationing. Counts every model request the process makes, by source and provider,
 * for the current UTC day. It changes no behaviour. In memory only: it resets at midnight UTC and on every restart
 * (a restart also loses the earlier part of the day, so the report says when counting started).
 *
 * Why requests and not tokens: Groq's free tier here allows ~100 REQUESTS/day, while the agent's own token budget is
 * far from its cap. A failed attempt is counted separately (a rate-limited try may or may not use the provider's quota).
 */
const state = { day: null, since: null, bySource: {} };

function today() {
  return new Date().toISOString().slice(0, 10);
}

function roll() {
  const d = today();
  if (state.day !== d) {
    state.day = d;
    state.since = new Date().toISOString();
    state.bySource = {};
  }
}

function cleanSource(s) {
  return String(s || "unlabelled").replace(/[^\w:.-]/g, "_").slice(0, 60) || "unlabelled";
}

/** One provider attempt. `ok` false means the attempt threw. */
function record(source, provider, { ok, tokens = 0 } = {}) {
  roll();
  const src = cleanSource(source);
  const row = (state.bySource[src] = state.bySource[src] || { ok: 0, failed: 0, tokens: 0, byProvider: {} });
  if (ok) {
    row.ok += 1;
    row.tokens += Number(tokens) || 0;
  } else row.failed += 1;
  const p = String(provider || "unknown");
  row.byProvider[p] = (row.byProvider[p] || 0) + 1;
}

function snapshot() {
  roll();
  const rows = Object.entries(state.bySource)
    .map(([source, r]) => ({ source, ok: r.ok, failed: r.failed, attempts: r.ok + r.failed, tokens: r.tokens, byProvider: { ...r.byProvider } }))
    .sort((a, b) => b.attempts - a.attempts);
  return { day: state.day, since: state.since, totalAttempts: rows.reduce((n, r) => n + r.attempts, 0), rows };
}

function reset() {
  state.day = null;
  state.since = null;
  state.bySource = {};
}

module.exports = { record, snapshot, reset };
