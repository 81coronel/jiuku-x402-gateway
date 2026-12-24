import { config, priceBaseUnits } from "../config.js";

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

export function buildPaymentRequired(resourceUrl: string): PaymentRequired {
  const option: PaymentOption = {
    scheme: "exact",
    network: networkName(config.chainId),
    maxAmountRequired: priceBaseUnits.toString(),
    resource: resourceUrl,
    description:
      "Per-call access to the Jiuku medical data query service via x402",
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
