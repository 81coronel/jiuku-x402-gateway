/**
 * Pluggable replay-protection store for consumed authorization nonces.
 *
 * The gateway accepts a signed EIP-3009 authorization at most once. Which
 * backing store remembers consumed nonces is selected by NONCE_STORE:
 *
 *   memory (default) - process-local Map, lost on restart, single instance
 *   file             - JSON file on disk, survives restarts (single host)
 *   redis            - shared Redis keys with TTL, for multi-instance setups
 *
 * All operations are async so a network-backed store (Redis) fits the same
 * interface as the in-memory one. Keys passed to a store are already
 * lowercased by the facade in src/payment/nonce.ts.
 */

export type NonceStoreKind = "memory" | "file" | "redis";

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

export interface NonceStore {
  /** Which backing store this instance is ("memory" | "file" | "redis"). */
  readonly kind: NonceStoreKind;

  /**
   * Atomically mark `key` as consumed for `ttlMs`.
   *
   * Returns true when the key was fresh (caller may proceed) and false when
   * it was already consumed and is still live (replay -> reject with 402).
   */
  consume(key: string, ttlMs: number, meta?: NonceMeta): Promise<boolean>;

  /** Metadata recorded when the key was consumed, if it is still live. */
  getMeta(key: string): Promise<NonceMeta | undefined>;

  /** Number of live (unexpired) nonce entries currently tracked. */
  count(): Promise<number>;

  /** Release resources (close sockets/handles). Safe to call repeatedly. */
  close(): Promise<void>;
}
