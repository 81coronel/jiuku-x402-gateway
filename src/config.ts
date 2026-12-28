import { createHash } from "node:crypto";
import { parsePricingTiers, usdToBaseUnits } from "./pricing.js";

/**
 * Gateway configuration.
 *
 * All values come from environment variables. See .env.example.
 *
 * SECURITY: never commit the real .env. The public repository must not
 * contain the Jiuku intranet address, wallet keys or any real patient data.
 */

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

const defaultPriceUsd = Number(process.env.PRICE_USD ?? 0.01);

export const config = {
  port: Number(process.env.PORT ?? 8080),

  // Kite Chain (EIP-155)
  // Testnet: chainId 2368, rpc https://rpc-testnet.gokite.ai/
  // Mainnet: chainId 2366
  chainId: Number(process.env.CHAIN_ID ?? 2368),
  rpcUrl: required("KITE_RPC_URL", "https://rpc-testnet.gokite.ai/"),

  // x402 payment parameters
  payTo: required("PAY_TO", "0x0000000000000000000000000000000000000000"),
  asset: required(
    "ASSET_ADDRESS",
    "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A", // pieUSD on Kite testnet
  ),
  assetName: process.env.ASSET_NAME ?? "pieUSD",
  assetVersion: process.env.ASSET_VERSION ?? "1",
  assetDecimals: Number(process.env.ASSET_DECIMALS ?? 6),
  priceUsd: defaultPriceUsd,
  // Tiered pricing per endpoint / indicator. PRICING_TIERS is a compact
  // "default=0.01,indicator:hba1c=0.05,endpoint:/v1/query=0.02" string.
  // Unset/blank -> a single default tier priced at PRICE_USD.
  // Precedence: indicator > endpoint > default. See src/pricing.ts.
  pricing: parsePricingTiers(process.env.PRICING_TIERS, defaultPriceUsd),

  // x402 facilitator (optional: set VERIFY_MODE=facilitator to use it)
  facilitatorUrl:
    process.env.FACILITATOR_URL ?? "https://facilitator.pieverse.io/v2",
  verifyMode: (process.env.VERIFY_MODE ?? "local") as "local" | "facilitator",

  // On-chain settlement via POST /v1/settle.
  // disabled (default) = endpoint answers 501, no outbound call
  // facilitator = gateway asks {FACILITATOR_URL}/settle to broadcast EIP-3009
  settleMode: (
    (process.env.SETTLE_MODE ?? "disabled").toLowerCase() === "facilitator"
      ? "facilitator"
      : "disabled"
  ) as "disabled" | "facilitator",

  // Jiuku query backend. NEVER point this at a production service and
  // commit the URL. Use an env file that is git-ignored.
  upstreamUrl: required("UPSTREAM_URL", "http://127.0.0.1:8090"),
  upstreamTimeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS ?? 15000),

  // Replay protection window (seconds). Nonces are remembered for this long.
  nonceTtlSeconds: Number(process.env.NONCE_TTL_SECONDS ?? 600),
};

/** Default-tier price in asset base units (USDC-style: 6 decimals). */
export const priceBaseUnits = usdToBaseUnits(
  config.pricing.defaultUsd,
  config.assetDecimals,
);

/** Deterministic demo salt so mock responses are stable but unique per key. */
export function demoSalt(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}
