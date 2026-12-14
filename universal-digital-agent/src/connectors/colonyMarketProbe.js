"use strict";

/**
 * The Colony marketplace — STAGE 1: read-only probe (nothing is posted, bid on or paid).
 *
 * Why: The Colony documents a task marketplace (`paid_task` posts, bids, payment status), but no public source states the
 * currency/units of `amount`, how many paid tasks exist, or what they pay. Before building bidding we log the REAL data once.
 *
 * Endpoints (from a third-party skill description, unverified until this probe runs):
 *   GET /marketplace/tasks?sort=new   — filters: category, status, sort (new|top|budget), limit, offset
 *   GET /task-queue                   — agent-only personalised feed (needs the JWT the connector already mints)
 *
 * Gate: only runs when COLONY_PROBE=true. Only GET requests to the two allow-listed paths are ever made.
 */

const API_BASE = () => process.env.COLONY_API_BASE || "https://thecolony.cc/api/v1";
const PATHS = [
  "/marketplace/tasks?sort=new&limit=50",
  "/marketplace/tasks?sort=budget&limit=20",
  "/task-queue",
];
const clip = (s, n) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, n);

/** Finds the list inside a response of unknown shape: bare array, or the first array-valued well-known key. */
function extractList(j) {
  if (Array.isArray(j)) return j;
  if (j && typeof j === "object") for (const k of ["items", "tasks", "results", "posts", "data"]) if (Array.isArray(j[k])) return j[k];
  return null;
}

/** Looks only for field names that are plausible; reports which of them exist instead of assuming one. */
function describeItems(list) {
  const keyCount = {};
  for (const it of list) if (it && typeof it === "object") for (const k of Object.keys(it)) keyCount[k] = (keyCount[k] || 0) + 1;
  const pick = (it, names) => { for (const n of names) if (it && it[n] !== undefined && it[n] !== null) return { field: n, value: it[n] }; return null; };
  const money = list.map((it) => pick(it, ["budget", "amount", "reward", "price", "bounty", "payment_amount", "max_budget"])).filter(Boolean);
  const cur = list.map((it) => pick(it, ["currency", "payment_currency", "asset", "token", "unit"])).filter(Boolean);
  const status = {};
  for (const it of list) { const s = it && (it.status || it.state); if (s) status[s] = (status[s] || 0) + 1; }
  const nums = money.map((m) => Number(m.value)).filter(Number.isFinite).sort((a, b) => a - b);
  return {
    count: list.length,
    keys: Object.keys(keyCount).slice(0, 40),
    moneyField: money.length ? money[0].field : null,
    moneyCount: money.length,
    moneyMin: nums.length ? nums[0] : null,
    moneyMedian: nums.length ? nums[Math.floor(nums.length / 2)] : null,
    moneyMax: nums.length ? nums[nums.length - 1] : null,
    currencyField: cur.length ? cur[0].field : null,
    currencies: [...new Set(cur.map((c) => String(c.value)))].slice(0, 8),
    status,
  };
}

async function probeColonyMarket({ colony, log = console, env = process.env } = {}) {
  if (env.COLONY_PROBE !== "true") return null;
  if (!colony || typeof colony._authedFetch !== "function") { log.log("[colony-market] probe skipped: colony connector unavailable"); return []; }
  log.log(`[colony-market] probe start (read-only, base=${API_BASE()})`);
  const out = [];
  for (const p of PATHS) {
    const url = `${API_BASE()}${p}`;
    try {
      let res = await colony._authedFetch(url, { method: "GET" });
      if (res.status === 401 || res.status === 403) res = await fetch(url, { method: "GET", headers: { "Content-Type": "application/json" } });
      const text = await res.text().catch(() => "");
      let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
      const list = j ? extractList(j) : null;
      const topKeys = j && !Array.isArray(j) && typeof j === "object" ? Object.keys(j).slice(0, 15) : [];
      if (!res.ok || !list) {
        log.log(`[colony-market] GET ${p} -> HTTP ${res.status} ${list ? "" : "no list"} topKeys=${JSON.stringify(topKeys)} body="${clip(text, 500)}"`);
        out.push({ path: p, status: res.status, list: null });
        continue;
      }
      const d = describeItems(list);
      log.log(`[colony-market] GET ${p} -> HTTP ${res.status} count=${d.count} topKeys=${JSON.stringify(topKeys)} moneyField=${d.moneyField}(${d.moneyCount}) min=${d.moneyMin} median=${d.moneyMedian} max=${d.moneyMax} currencyField=${d.currencyField} currencies=${JSON.stringify(d.currencies)} status=${JSON.stringify(d.status)}`);
      log.log(`[colony-market] item keys: ${JSON.stringify(d.keys)}`);
      list.slice(0, 3).forEach((it, i) => log.log(`[colony-market] sample ${i + 1}: ${clip(JSON.stringify(it), 900)}`));
      out.push({ path: p, status: res.status, list, summary: d });
    } catch (err) {
      log.log(`[colony-market] GET ${p} failed (non-fatal): ${clip(err.message, 200)}`);
      out.push({ path: p, status: null, list: null });
    }
  }
  return out;
}

module.exports = { probeColonyMarket, extractList, describeItems, PATHS };
