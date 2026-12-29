import net from "node:net";
import tls from "node:tls";
import type { NonceMeta, NonceStore } from "./types.js";

/**
 * Redis-backed nonce store for multi-instance deployments.
 *
 * Uses a tiny built-in RESP2 client over node:net (no extra dependency):
 *   - consume:  SET <prefix><nonce> <json> NX PX <ttlMs>   -> "OK" | nil
 *   - getMeta:  GET <prefix><nonce>
 *   - count:    SCAN 0 MATCH <prefix>* COUNT 500 (looped)
 *
 * The TTL is enforced by Redis itself (PX milliseconds), so entries expire
 * automatically and all gateway replicas share one replay-protection view.
 *
 * Supported REDIS_URL forms:
 *   redis://host:6379
 *   redis://:password@host:6379/2
 *   redis://user:password@host:6379/0
 *   rediss://host:6380            (TLS)
 */

export const DEFAULT_NONCE_KEY_PREFIX = "jiuku:x402:nonce:";

// ---- minimal RESP2 client ---------------------------------------------------

type RespValue = string | number | null | RespValue[] | Error;

const CRLF = Buffer.from("\r\n");

function encodeCommand(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const bytes = Buffer.from(arg, "utf8");
    parts.push(Buffer.from(`$${bytes.length}\r\n`), bytes, CRLF);
  }
  return Buffer.concat(parts);
}

/** Parse one complete RESP reply from `buf` at `offset`, or null if incomplete. */
function parseReply(
  buf: Buffer,
  offset: number,
): { value: RespValue; next: number } | null {
  if (offset >= buf.length) return null;
  const type = buf[offset];
  const lineEnd = buf.indexOf("\r\n", offset);
  if (lineEnd === -1) return null;
  const line = buf.toString("utf8", offset + 1, lineEnd);
  switch (type) {
    case 0x2b: // '+' simple string
      return { value: line, next: lineEnd + 2 };
    case 0x2d: // '-' error
      return { value: new Error(line), next: lineEnd + 2 };
    case 0x3a: // ':' integer
      return { value: Number(line), next: lineEnd + 2 };
    case 0x24: {
      // '$' bulk string
      const len = Number(line);
      if (len === -1) return { value: null, next: lineEnd + 2 };
      const start = lineEnd + 2;
      const end = start + len;
      if (buf.length < end + 2) return null;
      return { value: buf.toString("utf8", start, end), next: end + 2 };
    }
    case 0x2a: {
      // '*' array
      const count = Number(line);
      if (count === -1) return { value: null, next: lineEnd + 2 };
      const items: RespValue[] = [];
      let cursor = lineEnd + 2;
      for (let i = 0; i < count; i++) {
        const item = parseReply(buf, cursor);
        if (!item) return null;
        items.push(item.value);
        cursor = item.next;
      }
      return { value: items, next: cursor };
    }
    default:
      throw new Error(`unexpected RESP type byte 0x${type.toString(16)}`);
  }
}

interface Waiter {
  resolve: (value: RespValue) => void;
  reject: (error: Error) => void;
}

class RespClient {
  private socket: net.Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private waiters: Waiter[] = [];
  private connecting: Promise<void> | null = null;
  /** Serialises whole commands (connect + write + read reply). */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly url: URL) {}

  command(...args: string[]): Promise<RespValue> {
    const run = async (): Promise<RespValue> => {
      const socket = await this.ensureConnected();
      return this.send(socket, args);
    };
    const result = this.chain.then(run, run);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    this.connecting = null;
    this.buffer = Buffer.alloc(0);
    this.failWaiters(new Error("redis client closed"));
    if (socket) {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
    }
  }

  // ---- internals ----------------------------------------------------------

  private async ensureConnected(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) return this.socket;
    if (!this.connecting) {
      this.connecting = this.connectAndSetup().catch((error) => {
        this.connecting = null;
        throw error;
      });
    }
    await this.connecting;
    if (!this.socket) throw new Error("redis connection not established");
    return this.socket;
  }

  private async connectAndSetup(): Promise<void> {
    const host = this.url.hostname;
    const port = Number(this.url.port || 6379);
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      let sock: net.Socket;
      const onError = (error: Error) => reject(error);
      const onConnect = () => resolve(sock);
      sock =
        this.url.protocol === "rediss:"
          ? tls.connect({ host, port }, onConnect)
          : net.connect({ host, port }, onConnect);
      sock.once("error", onError);
      sock.setNoDelay(true);
    });

    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => {
      // Errors surface through pending waiters / the next command reconnect.
      if (this.socket === socket) this.dropConnection(socket);
    });
    socket.on("close", () => {
      if (this.socket === socket) this.dropConnection(socket);
    });

    const password = this.url.password
      ? decodeURIComponent(this.url.password)
      : "";
    const username = this.url.username
      ? decodeURIComponent(this.url.username)
      : "";
    if (password) {
      try {
        const reply = username
          ? await this.send(socket, ["AUTH", username, password])
          : await this.send(socket, ["AUTH", password]);
        if (reply instanceof Error) throw reply;
      } catch (error) {
        this.dropConnection(socket);
        socket.destroy();
        throw new Error(`redis AUTH failed: ${(error as Error).message}`);
      }
    }
    const dbPath = this.url.pathname.replace(/^\//, "");
    const db = Number(dbPath || "0");
    if (Number.isInteger(db) && db > 0) {
      try {
        const reply = await this.send(socket, ["SELECT", String(db)]);
        if (reply instanceof Error) throw reply;
      } catch (error) {
        this.dropConnection(socket);
        socket.destroy();
        throw new Error(`redis SELECT ${db} failed: ${(error as Error).message}`);
      }
    }
  }

  private dropConnection(socket: net.Socket): void {
    if (this.socket === socket) {
      this.socket = null;
      this.connecting = null;
      this.buffer = Buffer.alloc(0);
      this.failWaiters(new Error("redis connection closed"));
    }
  }

  private send(socket: net.Socket, args: string[]): Promise<RespValue> {
    return new Promise<RespValue>((resolve, reject) => {
      if (socket.destroyed) {
        reject(new Error("redis connection closed"));
        return;
      }
      this.waiters.push({ resolve, reject });
      socket.write(encodeCommand(args));
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.waiters.length > 0) {
      let parsed: { value: RespValue; next: number } | null;
      try {
        parsed = parseReply(this.buffer, 0);
      } catch (error) {
        this.failWaiters(error as Error);
        return;
      }
      if (!parsed) break;
      this.buffer = this.buffer.subarray(parsed.next);
      const waiter = this.waiters.shift()!;
      if (parsed.value instanceof Error) waiter.reject(parsed.value);
      else waiter.resolve(parsed.value);
    }
  }

  private failWaiters(error: Error): void {
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) waiter.reject(error);
  }
}

// ---- nonce store ------------------------------------------------------------

export interface RedisNonceStoreOptions {
  /** Key prefix; defaults to "jiuku:x402:nonce:". */
  keyPrefix?: string;
}

export class RedisNonceStore implements NonceStore {
  readonly kind = "redis" as const;
  private readonly client: RespClient;
  private readonly prefix: string;

  constructor(redisUrl: string, options: RedisNonceStoreOptions = {}) {
    const url = new URL(redisUrl);
    if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
      throw new Error(
        `REDIS_URL must start with redis:// or rediss:// (got "${url.protocol}//")`,
      );
    }
    this.client = new RespClient(url);
    this.prefix = options.keyPrefix ?? DEFAULT_NONCE_KEY_PREFIX;
  }

  async consume(key: string, ttlMs: number, meta?: NonceMeta): Promise<boolean> {
    const value = JSON.stringify({ meta: meta ?? null });
    const px = String(Math.max(1, Math.ceil(ttlMs)));
    const reply = await this.client.command(
      "SET",
      this.prefix + key,
      value,
      "NX",
      "PX",
      px,
    );
    return reply === "OK";
  }

  async getMeta(key: string): Promise<NonceMeta | undefined> {
    const reply = await this.client.command("GET", this.prefix + key);
    if (typeof reply !== "string") return undefined;
    try {
      const parsed = JSON.parse(reply) as { meta?: NonceMeta | null };
      return parsed?.meta ?? undefined;
    } catch {
      return undefined;
    }
  }

  async count(): Promise<number> {
    let cursor = "0";
    let total = 0;
    do {
      const reply = await this.client.command(
        "SCAN",
        cursor,
        "MATCH",
        `${this.prefix}*`,
        "COUNT",
        "500",
      );
      if (!Array.isArray(reply)) break;
      const nextCursor = reply[0];
      const keys = reply[1];
      cursor = typeof nextCursor === "string" ? nextCursor : "0";
      if (Array.isArray(keys)) total += keys.length;
    } while (cursor !== "0");
    return total;
  }

  async close(): Promise<void> {
    this.client.close();
  }
}
