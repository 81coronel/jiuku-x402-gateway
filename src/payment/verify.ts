import { config, priceBaseUnits } from "../config.js";
import { networkName } from "./challenge.js";

/**
 * EIP-3009 TransferWithAuthorization verification.
 *
 * The client signs an `exact` x402 payment: a TransferWithAuthorization
 * (EIP-3009) over the configured asset contract, then sends it in the
 * PAYMENT-SIGNATURE header:
 *
 *   PAYMENT-SIGNATURE: base64url({
 *     signature: "0x...",           // 65-byte EIP-712 signature
 *     authorization: {
 *       from: "0x...", to: "0x...", value: "10000",
 *       validAfter: "0", validBefore: "1730000000", nonce: "0x..."
 *     }
 *   })
 *
 * Local mode recovers the signer with viem and checks every field.
 * Facilitator mode additionally asks the Kite x402 facilitator to verify.
 */

export interface Eip3009Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

export interface PaymentSignature {
  signature: string;
  authorization: Eip3009Authorization;
}

export interface VerifyResult {
  ok: boolean;
  reason?: string;
  payer?: string;
  amount?: bigint;
}

const TYPED_DATA_PRIMARY_TYPE = "TransferWithAuthorization" as const;

function typedData(authorization: Eip3009Authorization, verifyingContract: string) {
  return {
    domain: {
      name: config.assetName,
      version: config.assetVersion,
      chainId: config.chainId,
      verifyingContract: verifyingContract as `0x${string}`,
    },
    primaryType: TYPED_DATA_PRIMARY_TYPE,
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    message: {
      from: authorization.from as `0x${string}`,
      to: authorization.to as `0x${string}`,
      value: authorization.value,
      validAfter: authorization.validAfter,
      validBefore: authorization.validBefore,
      nonce: authorization.nonce as `0x${string}`,
    },
  };
}

const AUTHORIZATION_FIELDS = [
  "from",
  "to",
  "value",
  "validAfter",
  "validBefore",
  "nonce",
] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Decode and structurally validate a PAYMENT-SIGNATURE header.
 *
 * The header is base64 (or base64url - Node's decoder accepts both) JSON:
 * `{ signature: string, authorization: { from, to, value, validAfter,
 * validBefore, nonce } }`. Unknown extra fields are preserved (forward
 * compatible), but every required field must be a non-empty string.
 *
 * Returns null for anything that is not a well-formed payment so callers
 * answer 400 (malformed) instead of running verification on garbage.
 */
export function parsePaymentSignature(header: string): PaymentSignature | null {
  if (typeof header !== "string" || header.trim() === "") return null;
  try {
    const json = JSON.parse(
      Buffer.from(header.trim(), "base64").toString("utf8"),
    ) as unknown;
    if (json === null || typeof json !== "object" || Array.isArray(json)) {
      return null;
    }
    const candidate = json as {
      signature?: unknown;
      authorization?: unknown;
    };
    if (!isNonEmptyString(candidate.signature)) return null;
    const authorization = candidate.authorization;
    if (
      authorization === null ||
      typeof authorization !== "object" ||
      Array.isArray(authorization)
    ) {
      return null;
    }
    const fields = authorization as Record<string, unknown>;
    for (const field of AUTHORIZATION_FIELDS) {
      if (!isNonEmptyString(fields[field])) return null;
    }
    return json as PaymentSignature;
  } catch {
    return null;
  }
}

/**
 * Verify an EIP-3009 payment against a required amount.
 *
 * `requiredBaseUnits` is the tier-resolved price for the request (indicator /
 * endpoint / default, see src/pricing.ts); it defaults to the default-tier
 * price for callers that do not have request context (e.g. settlement
 * fallback when the nonce was never seen at query time).
 */
export async function verifyPayment(
  payment: PaymentSignature,
  resourceUrl: string,
  requiredBaseUnits: bigint = priceBaseUnits,
): Promise<VerifyResult> {
  const auth = payment.authorization;

  // 1. Amount covers the quoted price.
  let value: bigint;
  try {
    value = BigInt(auth.value);
  } catch {
    return { ok: false, reason: "invalid value" };
  }
  if (value < requiredBaseUnits) {
    return {
      ok: false,
      reason: `amount below price (need ${requiredBaseUnits}, got ${value})`,
    };
  }

  // 2. Funds go to the gateway wallet.
  if (auth.to.toLowerCase() !== config.payTo.toLowerCase()) {
    return { ok: false, reason: "recipient mismatch" };
  }

  // 3. Time window is valid.
  const now = Math.floor(Date.now() / 1000);
  const validAfter = Number(auth.validAfter);
  const validBefore = Number(auth.validBefore);
  if (!(now > validAfter && now < validBefore)) {
    return { ok: false, reason: "authorization outside time window" };
  }

  // 4. Signature recovers to `from` over the EIP-3009 typed data.
  let recovered: string;
  try {
    const { verifyTypedData } = await import("viem");
    const valid = await verifyTypedData({
      ...typedData(auth, config.asset),
      address: auth.from as `0x${string}`,
      signature: payment.signature as `0x${string}`,
    });
    if (!valid) return { ok: false, reason: "signature invalid" };
    recovered = auth.from;
  } catch (error) {
    return {
      ok: false,
      reason: `signature verification failed: ${(error as Error).message}`,
    };
  }

  // 5. Optional: ask the Kite x402 facilitator to double-check.
  if (config.verifyMode === "facilitator") {
    const facilitatorOk = await facilitatorVerify(payment, resourceUrl);
    if (!facilitatorOk.ok) {
      return { ok: false, reason: facilitatorOk.reason };
    }
  }

  return { ok: true, payer: recovered, amount: value };
}

async function facilitatorVerify(
  payment: PaymentSignature,
  resourceUrl: string,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const response = await fetch(`${config.facilitatorUrl}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(8000),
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
    });
    if (!response.ok) {
      return { ok: false, reason: `facilitator verify ${response.status}` };
    }
    const result = (await response.json()) as { isValid?: boolean };
    if (!result.isValid) {
      return { ok: false, reason: "facilitator rejected payment" };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `facilitator unreachable: ${(error as Error).message}`,
    };
  }
}
