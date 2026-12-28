import { config } from "../config.js";

/**
 * Replay protection: a signed authorization must be accepted at most once.
 *
 * The nonce store is in-memory. For a single gateway instance this is
 * sufficient; a multi-instance deployment should swap this for Redis or
 * a database. Entries expire after NONCE_TTL_SECONDS.
 *
 * Each consumed nonce also remembers the price quote that accepted it
 * (tier, indicator, required amount in base units). Settlement re-verifies
 * the same authorization and uses this recorded price, so a tier-priced
 * query (e.g. hba1c at $0.05) cannot be settled later against the cheaper
 * default price.
 */

export interface NonceMeta {
  /** Required amount in asset base units, as a decimal string. */
  priceBaseUnits: string;
  /** Which pricing tier matched ("indicator" | "endpoint" | "default"). */
  tier?: string;
  /** Request path the nonce was consumed on. */
  endpoint?: string;
  /** Indicator that selected the price, when any. */
  indicator?: string;
}

interface NonceEntry {
  expiresAt: number;
  meta?: NonceMeta;
}

const seen = new Map<string, NonceEntry>();

export function consumeNonce(nonce: string, meta?: NonceMeta): boolean {
  const now = Date.now();
  // Lazy expiry pass.
  for (const [key, entry] of seen) {
    if (entry.expiresAt < now) seen.delete(key);
  }
  const key = nonce.toLowerCase();
  if (seen.has(key)) {
    return false;
  }
  seen.set(key, { expiresAt: now + config.nonceTtlSeconds * 1000, meta });
  return true;
}

/** Metadata recorded when the nonce was consumed, if it is still live. */
export function getNonceMeta(nonce: string): NonceMeta | undefined {
  const entry = seen.get(nonce.toLowerCase());
  if (!entry || entry.expiresAt < Date.now()) {
    return undefined;
  }
  return entry.meta;
}

export function nonceCount(): number {
  return seen.size;
}
