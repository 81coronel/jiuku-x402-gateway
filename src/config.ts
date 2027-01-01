import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parsePricingTiers, usdToBaseUnits } from "./pricing.js";
import type { NonceStoreKind } from "./payment/stores/types.js";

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

/**
 * NONCE_STORE selects the replay-protection backend:
 *   memory (default) | file | redis
 * Unknown values throw at startup so a typo can never silently fall back to
 * an in-memory store in a multi-instance deployment.
 */
export function parseNonceStoreKind(raw: string | undefined): NonceStoreKind {
  const value = (raw ?? "memory").trim().toLowerCase();
  if (value === "" || value === "memory" || value === "mem") return "memory";
  if (value === "file") return "file";
  if (value === "redis") return "redis";
  throw new Error(
    `Invalid NONCE_STORE "${raw}": expected memory | file | redis`,
  );
}

/**
 * HOST selects the interface the HTTP server binds to.
 *   unset / blank -> 0.0.0.0 (listen on all interfaces; container / direct-exposed default)
 *   127.0.0.1     -> loopback only, for deployments behind a local TLS reverse proxy
 *                    (Caddy / nginx on the same host) or a Tailscale-only listener.
 * Anything with whitespace or characters that cannot appear in an IP / hostname
 * throws at startup, so a typo fails loudly instead of binding the wrong interface.
 */
export function parseHost(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (value === "") return "0.0.0.0";
  if (!/^[0-9A-Za-z._:-]+$/.test(value)) {
    throw new Error(
      `Invalid HOST "${raw}": expected an IP address or hostname (e.g. 127.0.0.1, 0.0.0.0, ::)`,
    );
  }
  return value;
}

/** Parse a boolean env var; unknown/blank falls back to `fallback`. */
export function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "") return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(
    `Invalid boolean env value "${raw}": expected true/false (or 1/0, yes/no, on/off)`,
  );
}

/** Package version, read from package.json (works from src/ and dist/). */
function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const pkg = JSON.parse(raw) as { version?: string };
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const config = {
  version: readPackageVersion(),
  port: Number(process.env.PORT ?? 8080),
  // Bind address. Behind a same-host reverse proxy set HOST=127.0.0.1 so the
  // gateway is only reachable through TLS on 443 (see deploy.md).
  host: parseHost(process.env.HOST),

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

  // Replay-protection store backend.
  //   memory = process-local (default, single instance)
  //   file   = JSON file at NONCE_FILE (survives restarts, single host)
  //   redis  = shared Redis at REDIS_URL with key prefix NONCE_KEY_PREFIX
  nonceStore: parseNonceStoreKind(process.env.NONCE_STORE),
  nonceFile: process.env.NONCE_FILE ?? ".data/nonces.json",
  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  nonceKeyPrefix: process.env.NONCE_KEY_PREFIX ?? "jiuku:x402:nonce:",

  // Metrics endpoint (GET /metrics). Enabled by default; METRICS_ENABLED=false
  // makes it answer 404. When METRICS_TOKEN is set, scrapes must present it as
  // `Authorization: Bearer <token>` (or the X-Metrics-Token header).
  metricsEnabled: parseBool(process.env.METRICS_ENABLED, true),
  metricsToken: (process.env.METRICS_TOKEN ?? "").trim(),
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
