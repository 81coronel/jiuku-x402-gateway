import { config } from "../config.js";
import {
  createNonceStore,
  type NonceMeta,
  type NonceStore,
} from "./stores/index.js";

export type { NonceMeta, NonceStore, NonceStoreKind } from "./stores/index.js";

/**
 * Replay protection: a signed authorization must be accepted at most once.
 *
 * This module is the facade used by the routes (app.ts) and settlement
 * (settle.ts). The actual storage is pluggable via NONCE_STORE:
 *
 *   memory  process-local Map (default; lost on restart)
 *   file    JSON file on disk (survives restarts; single host)
 *   redis   shared Redis keys with TTL (multi-instance)
 *
 * Each consumed nonce also remembers the price quote that accepted it
 * (tier, indicator, required amount in base units). Settlement re-verifies
 * the same authorization and uses this recorded price, so a tier-priced
 * query (e.g. hba1c at $0.05) cannot be settled later against the cheaper
 * default price. All stores persist that metadata alongside the nonce.
 */

let store: NonceStore | null = null;

/** The active nonce store (lazily built from config on first use). */
export function getNonceStore(): NonceStore {
  if (!store) {
    store = createNonceStore({
      kind: config.nonceStore,
      filePath: config.nonceFile,
      redisUrl: config.redisUrl,
      keyPrefix: config.nonceKeyPrefix,
    });
  }
  return store;
}

/**
 * Replace the active store (tests, or an operator wiring a custom store).
 * Pass null to fall back to the config-selected store on next use.
 */
export function setNonceStore(next: NonceStore | null): void {
  store = next;
}

/** Mark `nonce` as consumed; false means replay (already used, still live). */
export async function consumeNonce(
  nonce: string,
  meta?: NonceMeta,
): Promise<boolean> {
  return getNonceStore().consume(
    nonce.toLowerCase(),
    config.nonceTtlSeconds * 1000,
    meta,
  );
}

/** Metadata recorded when the nonce was consumed, if it is still live. */
export async function getNonceMeta(
  nonce: string,
): Promise<NonceMeta | undefined> {
  return getNonceStore().getMeta(nonce.toLowerCase());
}

/** Number of live nonce entries currently tracked. */
export async function nonceCount(): Promise<number> {
  return getNonceStore().count();
}

/** Close the active store (graceful shutdown / tests). */
export async function closeNonceStore(): Promise<void> {
  if (store) {
    const active = store;
    store = null;
    await active.close();
  }
}
