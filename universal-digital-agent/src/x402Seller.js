"use strict";

/**
 * x402 seller: sells the Arabic-summary service per call in USDC (Coinbase CDP facilitator).
 *
 * SAFE BY DEFAULT: does nothing unless X402_PAY_TO is set AND the optional packages are installed.
 * Receive-only: needs only an address, never a private key. Testnet (Base Sepolia) until X402_ENV=production.
 *
 * Env:  X402_PAY_TO (0x… receiving address)   CDP_API_KEY_ID / CDP_API_KEY_SECRET (Coinbase facilitator)
 *       X402_ENV (development|production, default development)   X402_PRICE (default "$0.01")
 *       X402_NETWORK (default eip155:84532 on development, eip155:8453 on production)
 *       X402_MAX_PER_DAY (default 200)   X402_MAX_INPUT_CHARS (default 6000)
 */
const { handleSummary } = require("./services/arabicSummary");

const ROUTE = "/x402/summarize-ar";
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function optionalRequire(name) {
  try { return require(name); } catch { return null; }
}

/** @returns {Promise<{handler: Function|null, reason?: string, info?: object}>} */
async function createX402Handler(agent, { env = process.env, deps = {} } = {}) {
  const payTo = String(env.X402_PAY_TO || "").trim();
  if (!payTo) return { handler: null, reason: "X402_PAY_TO not set" };
  if (!ADDRESS_RE.test(payTo)) return { handler: null, reason: "X402_PAY_TO is not a valid 0x… EVM address" };
  if (!env.CDP_API_KEY_ID || !env.CDP_API_KEY_SECRET) return { handler: null, reason: "CDP_API_KEY_ID / CDP_API_KEY_SECRET not set" };

  const express = deps.express || optionalRequire("express");
  const cdp = deps.cdp || optionalRequire("@coinbase/cdp-sdk/x402");
  const x402Express = deps.x402Express || optionalRequire("@x402/express");
  if (!express || !cdp || !x402Express) return { handler: null, reason: "x402 packages not installed (express, @coinbase/cdp-sdk, @x402/express)" };

  const production = env.X402_ENV === "production";
  const network = env.X402_NETWORK || (production ? "eip155:8453" : "eip155:84532");
  const price = env.X402_PRICE || "$0.01";

  const server = await cdp.createX402Server({
    environment: production ? "production" : "development",
    payToConfig: { type: "address", evm: payTo },
    routes: { [`POST ${ROUTE}`]: { price, networks: [network], description: "Arabic summary of a text (max ~6000 chars), JSON body {\"text\": \"...\"}" } },
  });

  const app = express();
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

module.exports = { createX402Handler, attachX402, ROUTE };
