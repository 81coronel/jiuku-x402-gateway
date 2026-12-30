import { config, priceBaseUnits } from "../config.js";
import { normalizeSettlementOutcome, settlementDuration, settlements } from "../metrics.js";
import { quotePrice } from "../pricing.js";
import { networkName } from "./challenge.js";
import { getNonceMeta } from "./nonce.js";
import { verifyPayment, type PaymentSignature } from "./verify.js";

/**
 * Optional on-chain settlement via the Kite x402 facilitator.
 *
 * Flow:
 *   1. Agent pays for a query (see /v1/query) and receives a receipt that
 *      includes the authorization `nonce`.
 *   2. Agent (or the gateway operator) posts the same PAYMENT-SIGNATURE
 *      to POST /v1/settle.
 *   3. The gateway re-verifies the authorization locally, then asks the
 *      facilitator to broadcast the EIP-3009 transfer on Kite Chain.
 *   4. The transaction hash is recorded per nonce, so repeated settle
 *      calls are idempotent and never broadcast twice.
 *
 * Settlement is opt-in: when SETTLE_MODE=disabled the endpoint answers
 * 501 and no outbound facilitator call is ever made.
 */

export interface SettlementRecord {
  nonce: string;
  payer: string;
  amount: string;
  asset: string;
  chainId: number;
  network: string;
  txHash: string;
  settledAt: string;
}

export interface SettleResult {
  ok: boolean;
  alreadySettled?: boolean;
  record?: SettlementRecord;
  reason?: string;
  /** Suggested HTTP status when ok === false. */
  status?: number;
}

export interface SettleOptions {
  /**
   * Indicator of the query being settled. Only used when the nonce has no
   * recorded price (i.e. it was never consumed by a paid query on this
   * gateway); when omitted the /v1/query endpoint tier (or default) applies.
   */
  indicator?: string;
}

interface FacilitatorSettleResponse {
  success?: boolean;
  txHash?: string;
  transaction?: string;
  network?: string;
  errorReason?: string;
  error?: string;
}

const FACILITATOR_TIMEOUT_MS = 8000;

/** nonce (lowercase) -> settlement record. In-memory, single instance. */
const settled = new Map<string, SettlementRecord>();
/** nonce (lowercase) -> in-flight settle promise, to dedupe concurrent calls. */
const inFlight = new Map<string, Promise<SettleResult>>();

export function getSettlement(nonce: string): SettlementRecord | undefined {
  return settled.get(nonce.toLowerCase());
}

export function settlementCount(): number {
  return settled.size;
}

export function isSettlementEnabled(): boolean {
  return config.settleMode === "facilitator";
}

/**
 * Settle a verified payment. Instrumented wrapper around `settlePaymentInner`
 * so every attempt (including "already settled" and "disabled" outcomes) is
 * counted in `x402_settlements_total` and timed in
 * `x402_settlement_duration_seconds`.
 */
export async function settlePayment(
  payment: PaymentSignature,
  resourceUrl: string,
  options: SettleOptions = {},
): Promise<SettleResult> {
  const started = process.hrtime.bigint();
  const result = await settlePaymentInner(payment, resourceUrl, options);
  const outcome =
    !result.ok && result.status === 501
      ? "disabled"
      : normalizeSettlementOutcome(result);
  settlements.inc({ outcome });
  settlementDuration.observe(
    { outcome },
    Number(process.hrtime.bigint() - started) / 1e9,
  );
  return result;
}

async function settlePaymentInner(
  payment: PaymentSignature,
  resourceUrl: string,
  options: SettleOptions,
): Promise<SettleResult> {
  if (!isSettlementEnabled()) {
    return {
      ok: false,
      reason: "settlement disabled (set SETTLE_MODE=facilitator to enable)",
      status: 501,
    };
  }

  const key = payment.authorization.nonce.toLowerCase();

  const existing = settled.get(key);
  if (existing) {
    return { ok: true, alreadySettled: true, record: existing };
  }

  const running = inFlight.get(key);
  if (running) {
    const result = await running;
    return result.ok ? { ...result, alreadySettled: true } : result;
  }

  const task = doSettle(payment, resourceUrl, key, options);
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    inFlight.delete(key);
  }
}

async function doSettle(
  payment: PaymentSignature,
  resourceUrl: string,
  key: string,
  options: SettleOptions,
): Promise<SettleResult> {
  // Re-verify the authorization before asking the facilitator to spend gas.
  // The required amount is the tier price recorded when the nonce was
  // consumed at query time; if the nonce was never seen, fall back to the
  // /v1/query quote for the supplied indicator (or its endpoint/default tier).
  const recorded = await getNonceMeta(payment.authorization.nonce);
  const requiredBaseUnits = recorded
    ? BigInt(recorded.priceBaseUnits)
    : quotePrice(config.pricing, config.assetDecimals, {
        endpoint: "/v1/query",
        indicator: options.indicator,
      }).priceBaseUnits;
  const verified = await verifyPayment(payment, resourceUrl, requiredBaseUnits);
  if (!verified.ok) {
    return { ok: false, reason: verified.reason, status: 402 };
  }

  let response: Response;
  try {
    response = await fetch(
      `${config.facilitatorUrl.replace(/\/$/, "")}/settle`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(FACILITATOR_TIMEOUT_MS),
        body: JSON.stringify({
          x402Version: 1,
          scheme: "exact",
          network: networkName(config.chainId),
          resource: resourceUrl,
          payment: {
            signature: payment.signature,
            authorization: payment.authorization,
          },
        }),
      },
    );
  } catch (error) {
    return {
      ok: false,
      reason: `facilitator unreachable: ${(error as Error).message}`,
      status: 502,
    };
  }

  const text = await response.text().catch(() => "");
  let body: FacilitatorSettleResponse = {};
  try {
    body = text ? (JSON.parse(text) as FacilitatorSettleResponse) : {};
  } catch {
    // Non-JSON response body; keep the empty object.
  }

  if (!response.ok) {
    const detail = body.errorReason ?? body.error;
    return {
      ok: false,
      reason: `facilitator settle ${response.status}${detail ? `: ${detail}` : ""}`,
      status: 502,
    };
  }

  if (body.success === false) {
    return {
      ok: false,
      reason:
        body.errorReason ?? body.error ?? "facilitator rejected settlement",
      status: 502,
    };
  }

  const txHash = body.txHash ?? body.transaction;
  if (!txHash) {
    return {
      ok: false,
      reason: "facilitator returned no transaction hash",
      status: 502,
    };
  }

  const record: SettlementRecord = {
    nonce: payment.authorization.nonce,
    payer: verified.payer ?? payment.authorization.from,
    amount: (
      verified.amount ?? BigInt(payment.authorization.value)
    ).toString(),
    asset: config.asset,
    chainId: config.chainId,
    network: body.network ?? networkName(config.chainId),
    txHash,
    settledAt: new Date().toISOString(),
  };
  settled.set(key, record);
  return { ok: true, record };
}
