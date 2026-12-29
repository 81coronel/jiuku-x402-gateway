import { FileNonceStore } from "./file.js";
import { MemoryNonceStore } from "./memory.js";
import { RedisNonceStore } from "./redis.js";
import type { NonceStore, NonceStoreKind } from "./types.js";

export type { NonceMeta, NonceStore, NonceStoreKind } from "./types.js";
export { MemoryNonceStore } from "./memory.js";
export { FileNonceStore } from "./file.js";
export { RedisNonceStore, DEFAULT_NONCE_KEY_PREFIX } from "./redis.js";

export interface NonceStoreOptions {
  kind: NonceStoreKind;
  /** Path of the JSON file, used when kind === "file". */
  filePath: string;
  /** Redis URL, used when kind === "redis". */
  redisUrl: string;
  /** Redis key prefix, used when kind === "redis". */
  keyPrefix?: string;
}

/** Build the nonce store selected by NONCE_STORE. */
export function createNonceStore(options: NonceStoreOptions): NonceStore {
  switch (options.kind) {
    case "memory":
      return new MemoryNonceStore();
    case "file":
      return new FileNonceStore(options.filePath);
    case "redis":
      return new RedisNonceStore(options.redisUrl, {
        keyPrefix: options.keyPrefix,
      });
    default: {
      const unknown: never = options.kind;
      throw new Error(`Unknown NONCE_STORE: ${String(unknown)}`);
    }
  }
}
