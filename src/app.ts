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
 *
 * The app is exported separately from the server bootstrap (index.ts) so
 * integration tests can exercise routes without binding a fixed port.
 */

export const app = new Hono();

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
    return c.json({ error: "malformed PAYMENT-SIGNATURE" }, 400);
  }

  const result = await verifyPayment(payment, resourceUrl, quote.priceBaseUnits);
  if (!result.ok) {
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
    return c.json({ error: "nonce already used (replay detected)" }, 402);
  }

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
    return c.json(
      {
        error: "upstream unavailable",
        detail: (error as Error).message,
      },
      502,
    );
  }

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
