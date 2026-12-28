import { config, priceBaseUnits } from "../config.js";
import { DEFAULT_DESCRIPTION } from "../pricing.js";

/**
 * Build the x402 "payment required" payload returned with HTTP 402.
 *
 * Follows the x402 convention used by the Kite ecosystem:
 * the PAYMENT-REQUIRED header carries a base64url JSON object, and the
 * body mirrors it for human/agent readability.
 */
export interface PaymentRequired {
  x402Version: number;
  error: string;
  accepts: PaymentOption[];
}

export interface PaymentOption {
  scheme: "exact";
  network: string;
  maxAmountRequired: string;
  resource: string;
  description: string;
  mimeType: string;
  payTo: string;
  asset: string;
  maxTimeoutSeconds: number;
  extra: {
    name: string;
    version: string;
  };
}

export function networkName(chainId: number): string {
  if (chainId === 2368) return "kite-testnet";
  if (chainId === 2366) return "kite-mainnet";
  return `kite-chain-${chainId}`;
}

/**
 * Build the 402 payload for a quoted amount.
 *
 * `amountBaseUnits` defaults to the default-tier price so existing callers
 * keep working; the app passes the tier-resolved amount for the request
 * (see src/pricing.ts) so the challenge always quotes the right price.
 */
export function buildPaymentRequired(
  resourceUrl: string,
  amountBaseUnits: bigint = priceBaseUnits,
  description: string = DEFAULT_DESCRIPTION,
): PaymentRequired {
  const option: PaymentOption = {
    scheme: "exact",
    network: networkName(config.chainId),
    maxAmountRequired: amountBaseUnits.toString(),
    resource: resourceUrl,
    description,
    mimeType: "application/json",
    payTo: config.payTo,
    asset: config.asset,
    maxTimeoutSeconds: 60,
    extra: {
      name: config.assetName,
      version: config.assetVersion,
    },
  };

  return {
    x402Version: 1,
    error: "payment required",
    accepts: [option],
  };
}

export function paymentRequiredHeader(payload: PaymentRequired): string {
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}
