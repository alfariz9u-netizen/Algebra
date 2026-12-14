"use strict";

/**
 * x402 seller: sells the Arabic-summary service per call in USDC (Coinbase CDP facilitator).
 *
 * SAFE BY DEFAULT: does nothing unless X402_PAY_TO is set AND the optional packages are installed.
 * Receive-only: needs only an address, never a private key. Testnet (Base Sepolia) until X402_ENV=production.
 *
 * Env:  PAYMENT_WALLET_BASE (0x… receiving address; X402_PAY_TO overrides it)   CDP_API_KEY_ID / CDP_API_KEY_SECRET (Coinbase facilitator)
 *       X402_ENV (development|production, default development)   X402_PRICE (default "$0.01")
 *       X402_NETWORK (default eip155:84532 on development, eip155:8453 on production)
 *       X402_MAX_PER_DAY (default 200)   X402_MAX_INPUT_CHARS (default 6000)
 */
const { handleSummary } = require("./services/arabicSummary");

const ROUTE = "/x402/summarize-ar";
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Loads an optional package and says WHY it failed. "Not installed" and "installed but cannot be loaded" (for example an
 * ESM-only build or a missing export) need different fixes, and a silent null made them indistinguishable.
 */
async function loadOptional(name, failures) {
  try { return require(name); } catch (e1) {
    const notFound = e1 && e1.code === "MODULE_NOT_FOUND" && String(e1.message).includes(`'${name}'`);
    if (notFound) { failures.push(`${name}: not installed`); return null; }
    try {
      const ns = await import(name);
      return ns && ns.default && typeof ns.default === "object" && !ns.createX402Server && !ns.paymentMiddlewareFromHTTPServer ? { ...ns.default, ...ns } : ns;
    } catch (e2) {
      failures.push(`${name}: ${(e2 && (e2.code || e2.name)) || "error"} ${String((e2 && e2.message) || e2).split("\n")[0].slice(0, 160)}`);
      return null;
    }
  }
}

/** @returns {Promise<{handler: Function|null, reason?: string, info?: object}>} */
async function createX402Handler(agent, { env = process.env, deps = {} } = {}) {
  // One wallet for everything: X402_PAY_TO is optional and falls back to PAYMENT_WALLET_BASE, the address the
  // payment watcher already monitors — so what is received is exactly what gets recorded as income.
  const payTo = String(env.X402_PAY_TO || env.PAYMENT_WALLET_BASE || "").trim();
  if (!payTo) return { handler: null, reason: "X402_PAY_TO / PAYMENT_WALLET_BASE not set" };
  if (!ADDRESS_RE.test(payTo)) return { handler: null, reason: "X402_PAY_TO / PAYMENT_WALLET_BASE is not a valid 0x… EVM address" };
  if (env.X402_PAY_TO && env.PAYMENT_WALLET_BASE && env.X402_PAY_TO.trim().toLowerCase() !== env.PAYMENT_WALLET_BASE.trim().toLowerCase()) {
    console.warn("[x402] WARNING: X402_PAY_TO differs from PAYMENT_WALLET_BASE — payments will arrive at X402_PAY_TO but the payment watcher will not record them as income.");
  }
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) return { handler: null, reason: "CDP_API_KEY_ID / CDP_API_KEY_SECRET not set" };

  const failures = [];
  const expressMod = deps.express || (await loadOptional("express", failures));
  const express = expressMod && typeof expressMod !== "function" && typeof expressMod.default === "function" ? expressMod.default : expressMod;
  const cdp = deps.cdp || (await loadOptional("@coinbase/cdp-sdk/x402", failures));
  const x402Express = deps.x402Express || (await loadOptional("@x402/express", failures));
  if (!express || !cdp || !x402Express) return { handler: null, reason: `x402 packages unavailable — ${failures.join("; ") || "unknown"}` };

  const production = env.X402_ENV === "production";
  const network = env.X402_NETWORK || (production ? "eip155:8453" : "eip155:84532");
  const price = env.X402_PRICE || "$0.01";

  const server = await cdp.createX402Server({
    environment: production ? "production" : "development",
    payToConfig: { type: "address", evm: payTo },
    routes: { [`POST ${ROUTE}`]: { price, networks: [network], description: "Arabic summary of a text (max ~6000 chars), JSON body {\"text\": \"...\"}" } },
  });

  const app = express();
  // Render terminates TLS at its proxy, so the app itself only sees plain http. Without this, Express reports
  // req.protocol = "http" and the x402 middleware advertises an http:// resource URL, which Coinbase's Bazaar rejects
  // ("resource must start with 'https://'"). "trust proxy" makes req.protocol follow X-Forwarded-Proto.
  if (typeof app.set === "function") app.set("trust proxy", true);
  app.use(express.json({ limit: "32kb" }));
  app.use(x402Express.paymentMiddlewareFromHTTPServer(server));
  app.get("/x402/info", (_req, res) => res.json({ service: "arabic-summary", route: `POST ${ROUTE}`, price, network, input: { text: "string, 40..6000 chars" } }));
  app.post(ROUTE, async (req, res) => {
    const { status, json } = await handleSummary({ body: req.body }, { agent, price });
    res.status(status).json(json);
  });
  return { handler: app, info: { price, network, production, payTo } };
}

/** Routes only /x402/* to `handler`; every other request goes to the server's original listeners untouched. */
function attachX402(httpServer, handler) {
  const original = httpServer.listeners("request");
  httpServer.removeAllListeners("request");
  httpServer.on("request", (req, res) => {
    if (typeof req.url === "string" && req.url.startsWith("/x402/")) return handler(req, res);
    for (const l of original) l.call(httpServer, req, res);
  });
}

/** Unpaid probe of our own route: logs the resource URL we advertise in the 402 (its scheme is what Bazaar checks). */
async function logAdvertisedResource({ resource, fetchImpl, log }) {
  try {
    const r = await fetchImpl(resource, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: AbortSignal.timeout(15000) });
    let pr = null;
    const h = r && r.headers && typeof r.headers.get === "function" ? r.headers.get("payment-required") : null;
    if (h) { try { pr = JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch { /* not base64 json */ } }
    if (!pr && r && typeof r.text === "function") { try { pr = JSON.parse(await r.text()); } catch { /* not json */ } }
    const url = pr && pr.resource && (pr.resource.url || pr.resource);
    log.log(`[x402] advertised resource url in 402: ${url ? JSON.stringify(url).slice(0, 200) : "not found"} (HTTP ${r && r.status})`);
  } catch (err) {
    log.log(`[x402] resource probe failed (non-fatal): ${String((err && err.message) || err).slice(0, 120)}`);
  }
}

/**
 * One-shot, read-only self-check against Coinbase's public Bazaar validation endpoint (no API key needed).
 * It only LOGS what Coinbase reports (valid / simulation outcome / preflight failures), so a listing problem shows up
 * in the Render logs instead of silently never being cataloged. Never throws, never blocks startup, sends no secrets.
 */
async function validateBazaarListing({ env = process.env, fetchImpl = globalThis.fetch, log = console } = {}) {
  const base = String(env.X402_PUBLIC_URL || env.A2A_SERVER_PUBLIC_URL || env.RENDER_EXTERNAL_URL || "").trim().replace(/\/$/, "");
  if (!/^https:\/\//i.test(base)) { log.log("[x402] bazaar validate skipped: no public https URL (set A2A_SERVER_PUBLIC_URL)"); return null; }
  const resource = `${base}${ROUTE}`;
  try {
    const res = await fetchImpl("https://api.cdp.coinbase.com/platform/v2/x402/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resource, method: "POST" }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let j = null; try { j = JSON.parse(text); } catch { /* keep raw */ }
    if (!j) { log.log(`[x402] bazaar validate: HTTP ${res.status} ${text.slice(0, 200)}`); return null; }
    const outcome = j.simulation && j.simulation.outcome;
    log.log(`[x402] bazaar validate: HTTP ${res.status} valid=${j.valid} outcome=${outcome} bazaarExtension=${j.bazaarExtension ? "present" : "missing"}`);
    // Only what did NOT pass: the passing checks are noise and used to push the real reason past the log line limit.
    const pre = Array.isArray(j.preflight) ? j.preflight : [];
    for (const c of pre.filter((x) => x && x.passed === false)) {
      log.log(`[x402] bazaar preflight FAILED (${c.severity || "?"}) ${c.check}: ${String(c.detail || "").slice(0, 200)}${c.expected !== undefined ? ` expected=${JSON.stringify(c.expected)}` : ""}${c.actual !== undefined ? ` actual=${JSON.stringify(c.actual)}` : ""}`);
    }
    if (j.simulation && j.simulation.outcome !== "accepted") log.log(`[x402] bazaar simulation: ${JSON.stringify(j.simulation).slice(0, 500)}`);
    for (const k of ["error", "message", "reason", "rejectedReason"]) if (j[k]) log.log(`[x402] bazaar ${k}: ${String(typeof j[k] === "string" ? j[k] : JSON.stringify(j[k])).slice(0, 300)}`);
    if (j.valid === false) await logAdvertisedResource({ resource, fetchImpl, log });
    if (j.bazaarExtension) log.log(`[x402] bazaar extension served: ${JSON.stringify(j.bazaarExtension).slice(0, 700)}`);
    return j;
  } catch (err) {
    log.log(`[x402] bazaar validate failed (non-fatal): ${String((err && err.message) || err).slice(0, 160)}`);
    return null;
  }
}

module.exports = { createX402Handler, attachX402, validateBazaarListing, ROUTE };
