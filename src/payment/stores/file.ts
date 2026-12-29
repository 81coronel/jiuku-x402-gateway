import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { NonceMeta, NonceStore } from "./types.js";

interface StoredEntry {
  expiresAt: number;
  meta?: NonceMeta;
}

interface StoredFile {
  version: 1;
  nonces: Record<string, StoredEntry>;
}

/**
 * File-backed nonce store: a single JSON document rewritten atomically
 * (temp file + rename) on every mutation.
 *
 *   { "version": 1, "nonces": { "0xabc...": { "expiresAt": 1767..., "meta": {...} } } }
 *
 * Why: a gateway restart must not forget which authorizations were already
 * spent, otherwise a signed authorization could be replayed once per restart
 * within its validity window.
 *
 * Concurrency model: mutations inside one process are serialised through a
 * promise chain. Cross-process safety relies on atomic rename; if several
 * gateway processes share one file, use Redis instead (last writer wins on a
 * shared file can drop a consumed nonce).
 *
 * Failure model: a corrupt/unreadable file throws instead of being treated
 * as empty — replay protection fails closed rather than silently resetting.
 */
export class FileNonceStore implements NonceStore {
  readonly kind = "file" as const;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  consume(key: string, ttlMs: number, meta?: NonceMeta): Promise<boolean> {
    return this.enqueue(async () => {
      const now = Date.now();
      const data = await this.read();
      this.prune(data, now);
      if (Object.prototype.hasOwnProperty.call(data.nonces, key)) {
        return false;
      }
      data.nonces[key] = { expiresAt: now + ttlMs, meta };
      await this.write(data);
      return true;
    });
  }

  getMeta(key: string): Promise<NonceMeta | undefined> {
    return this.enqueue(async () => {
      const data = await this.read();
      const entry = data.nonces[key];
      if (!entry || entry.expiresAt <= Date.now()) {
        return undefined;
      }
      return entry.meta;
    });
  }

  count(): Promise<number> {
    return this.enqueue(async () => {
      const now = Date.now();
      const data = await this.read();
      this.prune(data, now);
      return Object.keys(data.nonces).length;
    });
  }

  async close(): Promise<void> {
    await this.queue.catch(() => {});
  }

  // ---- internals ----------------------------------------------------------

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async read(): Promise<StoredFile> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, nonces: {} };
      }
      throw error;
    }
    if (raw.trim() === "") {
      return { version: 1, nonces: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(
        `nonce store file is not valid JSON: ${this.filePath} (refusing to reset replay protection)`,
      );
    }
    const doc = parsed as Partial<StoredFile>;
    if (
      !doc ||
      typeof doc !== "object" ||
      doc.version !== 1 ||
      !doc.nonces ||
      typeof doc.nonces !== "object"
    ) {
      throw new Error(
        `nonce store file has an unexpected shape: ${this.filePath} (refusing to reset replay protection)`,
      );
    }
    return { version: 1, nonces: doc.nonces };
  }

  private async write(data: StoredFile): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(data), "utf8");
      await rename(tmp, this.filePath);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  private prune(data: StoredFile, now: number): void {
    for (const [key, entry] of Object.entries(data.nonces)) {
      if (!entry || typeof entry.expiresAt !== "number" || entry.expiresAt <= now) {
        delete data.nonces[key];
      }
    }
  }
}
