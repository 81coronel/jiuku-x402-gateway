import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { config } from "./config.js";
import {
  describeQuote,
  extractIndicator,
  pricingTable,
  quotePrice,
} from "./pricing.js";
import {
  buildPaymentRequired,
  paymentRequiredHeader,
} from "./payment/challenge.js";
import {
  parsePaymentSignature,
  verifyPayment,
} from "./payment/verify.js";
import { consumeNonce, getNonceStore, nonceCount } from "./payment/nonce.js";
import {
  getSettlement,
  isSettlementEnabled,
  settlePayment,
  settlementCount,
} from "./payment/settle.js";
import { forwardToUpstream } from "./proxy.js";
import {
  httpRequestDuration,
  httpRequests,
  malformedPayments,
  normalizeRejectReason,
  normalizeRoute,
  paymentChallenges,
  paymentsRejected,
  paymentsVerified,
  queriesServed,
  registry,
  renderGauges,
  replaysRejected,
  revenueBaseUnits,
  settlements,
  upstreamErrors,
  type GaugeDefinition,
} from "./metrics.js";

/**
 * Jiuku x402 Gateway (HTTP app)
 * =============================
 * A pay-per-call x402 gateway in front of the Jiuku medical data query
 * service, for AI Agents on Kite Chain (chainId 2368 testnet).
 *
 * Flow:
 *   1. Agent calls GET/POST /v1/query
 *   2. Gateway answers 402 + PAYMENT-REQUIRED (price, payTo, asset)
 *   3. Agent signs an EIP-3009 TransferWithAuthorization (USDC-style)
 *   4. Agent retries with PAYMENT-SIGNATURE
 *   5. Gateway verifies the signature against the tier-resolved price for
 *      the request (indicator > endpoint > default, see src/pricing.ts),
 *      consumes the nonce, forwards the request to Jiuku, and returns data
 *      + payment receipt headers.
 *   6. Optionally, the same PAYMENT-SIGNATURE can be posted to
 *      POST /v1/settle to broadcast the transfer via the Kite facilitator.
 *   7. GET /v1/pricing (free) lists the configured tiers for agents.
 *   8. GET /metrics exposes Prometheus-format process metrics (request,
 *      challenge, verification, replay, upstream and settlement counters
 *      plus runtime gauges) for operators; JSON via ?format=json.
 *
 * The app is exported separately from the server bootstrap (index.ts) so
 * integration tests can exercise routes without binding a fixed port.
 */

export const app = new Hono();

// ---- request metrics (first middleware: wraps every route) -----------------

app.use("*", async (c, next) => {
  const started = process.hrtime.bigint();
  await next();
  const elapsed = Number(process.hrtime.bigint() - started) / 1e9;
  const route = normalizeRoute(new URL(c.req.url).pathname);
  httpRequests.inc({ route, method: c.req.method, status: c.res.status });
  httpRequestDuration.observe({ route }, elapsed);
});

/** Constant-time token comparison (hash both sides to equalise length). */
function tokenMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// ---- metrics endpoint (Prometheus text format, or ?format=json) -----------

app.get("/metrics", async (c) => {
  if (!config.metricsEnabled) {
    return c.json({ error: "metrics disabled (set METRICS_ENABLED=true)" }, 404);
  }

  // Optional bearer protection for public deployments: when METRICS_TOKEN is
  // set, scrapes must send `Authorization: Bearer <token>` or X-Metrics-Token.
  if (config.metricsToken) {
    const auth = c.req.header("authorization") ?? "";
    const bearer = /^Bearer\s+/i.test(auth)
      ? auth.replace(/^Bearer\s+/i, "").trim()
      : "";
    const provided = bearer || c.req.header("x-metrics-token") || "";
    if (!provided || !tokenMatches(provided, config.metricsToken)) {
      c.header("www-authenticate", 'Bearer realm="metrics"');
      return c.json({ error: "unauthorized" }, 401);
    }
  }

  const buildLabels = {
    version: config.version,
    chain_id: String(config.chainId),
    verify_mode: config.verifyMode,
    settle_mode: config.settleMode,
    nonce_store: getNonceStore().kind,
    asset: config.asset,
  };

  const gauges: GaugeDefinition[] = [
    {
      name: "x402_nonces_tracked",
      help: "Live entries in the active nonce store.",
      samples: [{ value: await nonceCount() }],
    },
    {
      name: "x402_settlements_recorded",
      help: "Settlement records kept in memory by this instance.",
      samples: [{ value: settlementCount() }],
    },
    {
      name: "x402_uptime_seconds",
      help: "Seconds since the gateway process started.",
      samples: [{ value: Math.round(process.uptime() * 1000) / 1000 }],
    },
    {
      name: "x402_build_info",
      help: "Build and configuration info; always 1.",
      samples: [{ labels: buildLabels, value: 1 }],
    },
  ];

  const format = (c.req.query("format") ?? "").trim().toLowerCase();
  const accept = (c.req.header("accept") ?? "").toLowerCase();
  const wantsJson =
    format === "json" ||
    (format === "" &&
      accept.includes("application/json") &&
      !accept.includes("text/plain"));

  if (wantsJson) {
    const snapshot = registry.snapshot();
    return c.json({
      ok: true,
      service: "jiuku-x402-gateway",
      timestamp: new Date().toISOString(),
      ...snapshot,
      gauges: {
        x402_nonces_tracked: await nonceCount(),
        x402_settlements_recorded: settlementCount(),
        x402_uptime_seconds: Math.round(process.uptime() * 1000) / 1000,
      },
      build: buildLabels,
    });
  }

  c.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
  c.header("cache-control", "no-store");
  return c.body(registry.render() + renderGauges(gauges));
});

app.get("/healthz", async (c) =>
  c.json({
    ok: true,
    service: "jiuku-x402-gateway",
    chainId: config.chainId,
    verifyMode: config.verifyMode,
    settleMode: config.settleMode,
    nonceStore: getNonceStore().kind,
    noncesTracked: await nonceCount(),
    settlements: settlementCount(),
    metricsEnabled: config.metricsEnabled,
    pricing: {
      defaultUsd: config.pricing.defaultUsd,
      endpoints: Object.keys(config.pricing.endpoints),
      indicators: Object.keys(config.pricing.indicators),
    },
  }),
);

// ---- pricing discovery (free, registered BEFORE the /v1/* wildcard) --------

// Agents can read the tier table before paying, so they know what a given
// indicator / endpoint will cost in asset base units.
app.get("/v1/pricing", (c) =>
  c.json({
    ok: true,
    asset: config.asset,
    assetDecimals: config.assetDecimals,
    ...pricingTable(config.pricing, config.assetDecimals),
  }),
);

// ---- settlement (registered BEFORE the /v1/* wildcard) --------------------

// Settle a previously verified payment on-chain via the Kite facilitator.
// Accepts the PAYMENT-SIGNATURE header or { "paymentSignature": "<base64>" }.
app.post("/v1/settle", async (c) => {
  if (!isSettlementEnabled()) {
    settlements.inc({ outcome: "disabled" });
    return c.json(
      {
        error: "settlement disabled",
        hint: "set SETTLE_MODE=facilitator to enable on-chain settlement via the Kite facilitator",
      },
      501,
    );
  }

  const body = (await c.req.json().catch(() => null)) as {
    paymentSignature?: unknown;
    indicator?: unknown;
  } | null;

  let header = c.req.header("payment-signature");
  if (!header && body && typeof body.paymentSignature === "string") {
    header = body.paymentSignature;
  }
  if (!header) {
    malformedPayments.inc({ endpoint: "settle" });
    return c.json(
      {
        error:
          "missing PAYMENT-SIGNATURE header (or paymentSignature in JSON body)",
      },
      400,
    );
  }

  const payment = parsePaymentSignature(header);
  if (!payment) {
    malformedPayments.inc({ endpoint: "settle" });
    return c.json({ error: "malformed PAYMENT-SIGNATURE" }, 400);
  }

  // Optional indicator lets settlement price a nonce that was never consumed
  // by a paid query (otherwise the recorded query price / default applies).
  const indicator =
    (typeof body?.indicator === "string" && body.indicator.trim()) ||
    c.req.query("indicator") ||
    undefined;

  const resourceUrl = new URL(c.req.url).toString();
  const result = await settlePayment(payment, resourceUrl, { indicator });
  if (!result.ok || !result.record) {
    c.header("x-settlement-error", result.reason ?? "unknown");
    return c.json(
      { error: "settlement failed", reason: result.reason },
      (result.status ?? 502) as 402 | 501 | 502,
    );
  }

  const receipt = {
    ...result.record,
    alreadySettled: result.alreadySettled ?? false,
  };
  c.header("x-settlement-receipt", JSON.stringify(receipt));
  return c.json({ ok: true, ...receipt });
});

// Look up the settlement record (tx hash) for a previously settled nonce.
app.get("/v1/settle/:nonce", (c) => {
  const record = getSettlement(c.req.param("nonce"));
  if (!record) {
    return c.json(
      { error: "unknown nonce (not settled by this gateway)" },
      404,
    );
  }
  return c.json({ ok: true, ...record });
});

// ---- monetized query proxy -------------------------------------------------

// Everything else under /v1/* is monetized.
app.all("/v1/*", async (c) => {
  const url = new URL(c.req.url);
  const resourceUrl = url.toString();
  const paymentHeader = c.req.header("payment-signature");

  // Read the raw body once: it is both the pricing input (the `indicator`
  // field selects the tier) and the payload forwarded upstream after payment.
  const rawBody = await c.req.arrayBuffer();
  const indicator = extractIndicator(c.req.query("indicator"), rawBody);
  const quote = quotePrice(config.pricing, config.assetDecimals, {
    endpoint: url.pathname,
    indicator,
  });

  // No payment -> 402 challenge quoting the tier-resolved price.
  if (!paymentHeader) {
    paymentChallenges.inc({ tier: quote.tier });
    const payload = buildPaymentRequired(
      resourceUrl,
      quote.priceBaseUnits,
      describeQuote(quote),
    );
    c.header("payment-required", paymentRequiredHeader(payload));
    c.status(402);
    return c.json(payload);
  }

  // Parse and verify the payment against the quoted amount.
  const payment = parsePaymentSignature(paymentHeader);
  if (!payment) {
    malformedPayments.inc({ endpoint: "query" });
    return c.json({ error: "malformed PAYMENT-SIGNATURE" }, 400);
  }

  const result = await verifyPayment(payment, resourceUrl, quote.priceBaseUnits);
  if (!result.ok) {
    paymentsRejected.inc({ reason: normalizeRejectReason(result.reason) });
    c.header("x-payment-error", result.reason ?? "unknown");
    return c.json(
      { error: "payment verification failed", reason: result.reason },
      402,
    );
  }

  // Replay protection: one authorization, one call. Remember the price
  // quote so settlement can re-verify against the same tier price.
  // The nonce store may be file- or Redis-backed (NONCE_STORE), hence await.
  if (
    !(await consumeNonce(payment.authorization.nonce, {
      priceBaseUnits: quote.priceBaseUnits.toString(),
      tier: quote.tier,
      endpoint: quote.endpoint,
      indicator: quote.indicator,
    }))
  ) {
    replaysRejected.inc();
    return c.json({ error: "nonce already used (replay detected)" }, 402);
  }

  // Payment accepted: the nonce is spent and the amount is booked as revenue
  // even if the upstream call below turns out to be unavailable.
  paymentsVerified.inc({ tier: quote.tier });
  revenueBaseUnits.inc({ tier: quote.tier }, Number(result.amount ?? 0n));

  // Verified -> forward to Jiuku.
  const path = url.pathname + url.search;
  let upstream: Response;
  try {
    upstream = await forwardToUpstream(
      path,
      c.req.method,
      rawBody.byteLength > 0 ? rawBody : undefined,
      {
        "x-payer": result.payer ?? "",
        "x-payment-amount": result.amount?.toString() ?? "0",
      },
    );
  } catch (error) {
    upstreamErrors.inc();
    return c.json(
      {
        error: "upstream unavailable",
        detail: (error as Error).message,
      },
      502,
    );
  }

  queriesServed.inc({ tier: quote.tier });

  // Attach a payment receipt (nonce lets the caller settle later; price /
  // tier / indicator record which quote was paid).
  upstream.headers.set(
    "x-payment-receipt",
    JSON.stringify({
      payer: result.payer,
      amount: result.amount?.toString() ?? "0",
      price: quote.priceBaseUnits.toString(),
      priceUsd: quote.priceUsd,
      tier: quote.tier,
      indicator: quote.indicator,
      asset: config.asset,
      chainId: config.chainId,
      nonce: payment.authorization.nonce,
      settledAt: new Date().toISOString(),
    }),
  );
  return upstream;
});
