import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { config } from "./config.js";
import {
  buildPaymentRequired,
  paymentRequiredHeader,
} from "./payment/challenge.js";
import {
  parsePaymentSignature,
  verifyPayment,
} from "./payment/verify.js";
import { consumeNonce, nonceCount } from "./payment/nonce.js";
import { forwardToUpstream } from "./proxy.js";

/**
 * Jiuku x402 Gateway
 * ==================
 * A pay-per-call x402 gateway in front of the Jiuku medical data query
 * service, for AI Agents on Kite Chain (chainId 2368 testnet).
 *
 * Flow:
 *   1. Agent calls GET/POST /v1/query
 *   2. Gateway answers 402 + PAYMENT-REQUIRED (price, payTo, asset)
 *   3. Agent signs an EIP-3009 TransferWithAuthorization (USDC-style)
 *   4. Agent retries with PAYMENT-SIGNATURE
 *   5. Gateway verifies the signature, consumes the nonce, forwards the
 *      request to Jiuku, and returns data + payment receipt headers.
 */

const app = new Hono();

app.get("/healthz", (c) =>
  c.json({
    ok: true,
    service: "jiuku-x402-gateway",
    chainId: config.chainId,
    verifyMode: config.verifyMode,
    noncesTracked: nonceCount(),
  }),
);

// Everything under /v1/* is monetized.
app.all("/v1/*", async (c) => {
  const resourceUrl = new URL(c.req.url).toString();
  const paymentHeader = c.req.header("payment-signature");

  // No payment -> 402 challenge.
  if (!paymentHeader) {
    const payload = buildPaymentRequired(resourceUrl);
    c.header("payment-required", paymentRequiredHeader(payload));
    c.status(402);
    return c.json(payload);
  }

  // Parse and verify the payment.
  const payment = parsePaymentSignature(paymentHeader);
  if (!payment) {
    return c.json({ error: "malformed PAYMENT-SIGNATURE" }, 400);
  }

  const result = await verifyPayment(payment, resourceUrl);
  if (!result.ok) {
    c.header("x-payment-error", result.reason ?? "unknown");
    return c.json(
      { error: "payment verification failed", reason: result.reason },
      402,
    );
  }

  // Replay protection: one authorization, one call.
  if (!consumeNonce(payment.authorization.nonce)) {
    return c.json({ error: "nonce already used (replay detected)" }, 402);
  }

  // Verified -> forward to Jiuku.
  const path = new URL(c.req.url).pathname + new URL(c.req.url).search;
  const rawBody = await c.req.arrayBuffer();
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

  // Attach a payment receipt.
  upstream.headers.set(
    "x-payment-receipt",
    JSON.stringify({
      payer: result.payer,
      amount: result.amount?.toString() ?? "0",
      asset: config.asset,
      chainId: config.chainId,
      settledAt: new Date().toISOString(),
    }),
  );
  return upstream;
});

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(
    `[jiuku-x402-gateway] listening on :${info.port} ` +
      `(chainId ${config.chainId}, payTo ${config.payTo}, ` +
      `upstream ${config.upstreamUrl}, verify ${config.verifyMode})`,
  );
});
