import type { NonceMeta, NonceStore } from "./types.js";

interface NonceEntry {
  expiresAt: number;
  meta?: NonceMeta;
}

/**
 * Process-local nonce store (default).
 *
 * Sufficient for a single gateway instance. Entries are lost on restart, so
 * an authorization signed before a restart could be replayed afterwards —
 * use the file or Redis store when that matters.
 */
export class MemoryNonceStore implements NonceStore {
  readonly kind = "memory" as const;
  private readonly seen = new Map<string, NonceEntry>();

  async consume(key: string, ttlMs: number, meta?: NonceMeta): Promise<boolean> {
    const now = Date.now();
    // Lazy expiry pass.
    for (const [k, entry] of this.seen) {
      if (entry.expiresAt <= now) this.seen.delete(k);
    }
    if (this.seen.has(key)) {
      return false;
    }
    this.seen.set(key, { expiresAt: now + ttlMs, meta });
    return true;
  }

  async getMeta(key: string): Promise<NonceMeta | undefined> {
    const entry = this.seen.get(key);
    if (!entry || entry.expiresAt <= Date.now()) {
      return undefined;
    }
    return entry.meta;
  }

  async count(): Promise<number> {
    const now = Date.now();
    for (const [k, entry] of this.seen) {
      if (entry.expiresAt <= now) this.seen.delete(k);
    }
    return this.seen.size;
  }

  async close(): Promise<void> {
    this.seen.clear();
  }
}
