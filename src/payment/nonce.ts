import { config } from "../config.js";

/**
 * Replay protection: a signed authorization must be accepted at most once.
 *
 * The nonce store is in-memory. For a single gateway instance this is
 * sufficient; a multi-instance deployment should swap this for Redis or
 * a database. Entries expire after NONCE_TTL_SECONDS.
 */

const seen = new Map<string, number>();

export function consumeNonce(nonce: string): boolean {
  const now = Date.now();
  // Lazy expiry pass.
  for (const [key, expiresAt] of seen) {
    if (expiresAt < now) seen.delete(key);
  }
  const key = nonce.toLowerCase();
  if (seen.has(key)) {
    return false;
  }
  seen.set(key, now + config.nonceTtlSeconds * 1000);
  return true;
}

export function nonceCount(): number {
  return seen.size;
}
