import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import net from "node:net";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { privateKeyToAccount } from "viem/accounts";

// Configure the gateway BEFORE importing it (config reads env at load time).
process.env.PAY_TO = "0x1111111111111111111111111111111111111111";
process.env.PRICE_USD = "0.01";
process.env.CHAIN_ID = "2368";
process.env.ASSET_ADDRESS = "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A";
process.env.ASSET_NAME = "pieUSD";
process.env.ASSET_VERSION = "1";
process.env.UPSTREAM_URL = "http://127.0.0.1:8090";
process.env.VERIFY_MODE = "local";
process.env.SETTLE_MODE = "disabled";
process.env.NONCE_STORE = "memory";
process.env.NONCE_TTL_SECONDS = "600";

const { config, parseNonceStoreKind } = await import("../src/config.js");
const { app } = await import("../src/app.js");
const {
  consumeNonce,
  getNonceMeta,
  nonceCount,
  getNonceStore,
  setNonceStore,
  closeNonceStore,
} = await import("../src/payment/nonce.js");
const { MemoryNonceStore, FileNonceStore, RedisNonceStore } = await import(
  "../src/payment/stores/index.js"
);
type NonceMeta = import("../src/payment/stores/types.js").NonceMeta;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const randomNonce = () =>
  "0x" +
  Array.from({ length: 64 }, () =>
    "0123456789abcdef"[Math.floor(Math.random() * 16)],
  ).join("");

const META: NonceMeta = {
  priceBaseUnits: "50000",
  tier: "indicator",
  endpoint: "/v1/query",
  indicator: "hba1c",
};

// ============================================================================
// MemoryNonceStore
// ============================================================================

describe("MemoryNonceStore", () => {
  it("accepts a nonce once and rejects replays", async () => {
    const store = new MemoryNonceStore();
    const key = randomNonce();
    expect(await store.consume(key, 60_000)).toBe(true);
    expect(await store.consume(key, 60_000)).toBe(false);
    expect(store.kind).toBe("memory");
  });

  it("remembers the quote metadata for live nonces", async () => {
    const store = new MemoryNonceStore();
    const key = randomNonce();
    await store.consume(key, 60_000, META);
    expect(await store.getMeta(key)).toEqual(META);
    expect(await store.getMeta(randomNonce())).toBeUndefined();
    expect(await store.count()).toBe(1);
  });

  it("expires entries after the TTL", async () => {
    const store = new MemoryNonceStore();
    const key = randomNonce();
    expect(await store.consume(key, 15, META)).toBe(true);
    await sleep(40);
    expect(await store.getMeta(key)).toBeUndefined();
    expect(await store.count()).toBe(0);
    // Expired nonce can be accepted again (the signed authorization itself
    // would already be outside its validBefore window on-chain).
    expect(await store.consume(key, 60_000)).toBe(true);
  });

  it("clears all entries on close", async () => {
    const store = new MemoryNonceStore();
    const key = randomNonce();
    await store.consume(key, 60_000);
    await store.close();
    expect(await store.count()).toBe(0);
  });
});

// ============================================================================
// FileNonceStore
// ============================================================================

describe("FileNonceStore", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "jiuku-nonce-file-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("persists consumed nonces and metadata to a JSON file", async () => {
    const file = join(dir, "basic.json");
    const store = new FileNonceStore(file);
    const key = randomNonce();

    expect(store.kind).toBe("file");
    expect(await store.consume(key, 60_000, META)).toBe(true);
    expect(await store.consume(key, 60_000, META)).toBe(false);
    expect(await store.getMeta(key)).toEqual(META);
    expect(await store.count()).toBe(1);

    const onDisk = JSON.parse(await readFile(file, "utf8"));
    expect(onDisk.version).toBe(1);
    expect(Object.keys(onDisk.nonces)).toEqual([key]);
    expect(onDisk.nonces[key].meta).toEqual(META);
    expect(onDisk.nonces[key].expiresAt).toBeGreaterThan(Date.now());
  });

  it("survives a restart: a fresh instance still rejects the consumed nonce", async () => {
    const file = join(dir, "restart.json");
    const key = randomNonce();

    const before = new FileNonceStore(file);
    expect(await before.consume(key, 60_000, META)).toBe(true);

    // Simulated process restart: brand-new store instance over the same file.
    const after = new FileNonceStore(file);
    expect(await after.consume(key, 60_000)).toBe(false);
    expect(await after.getMeta(key)).toEqual(META);
    expect(await after.count()).toBe(1);
  });

  it("creates missing parent directories", async () => {
    const file = join(dir, "nested", "deeper", "nonces.json");
    const store = new FileNonceStore(file);
    expect(await store.consume(randomNonce(), 60_000)).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8")).version).toBe(1);
  });

  it("prunes expired entries on the next mutation and allows reuse", async () => {
    const file = join(dir, "expiry.json");
    const store = new FileNonceStore(file);
    const key = randomNonce();

    expect(await store.consume(key, 20, META)).toBe(true);
    await sleep(50);

    expect(await store.getMeta(key)).toBeUndefined();
    expect(await store.count()).toBe(0);
    expect(await store.consume(key, 60_000)).toBe(true);
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(onDisk.nonces)).toEqual([key]);
  });

  it("serialises concurrent consume calls: exactly one wins for the same nonce", async () => {
    const file = join(dir, "concurrent-same.json");
    const store = new FileNonceStore(file);
    const key = randomNonce();

    const results = await Promise.all(
      Array.from({ length: 12 }, () => store.consume(key, 60_000, META)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.count()).toBe(1);
    expect(JSON.parse(await readFile(file, "utf8")).nonces[key]).toBeTruthy();
  });

  it("keeps the file valid under concurrent distinct consumes", async () => {
    const file = join(dir, "concurrent-distinct.json");
    const store = new FileNonceStore(file);
    const keys = Array.from({ length: 20 }, () => randomNonce());

    const results = await Promise.all(
      keys.map((k) => store.consume(k, 60_000, META)),
    );
    expect(results.every(Boolean)).toBe(true);
    expect(await store.count()).toBe(20);

    const onDisk = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(onDisk.nonces).sort()).toEqual([...keys].sort());
    // Atomic write leaves no temp files behind.
    const files = await readdir(dir);
    expect(files.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("fails closed when the store file is corrupt", async () => {
    const file = join(dir, "corrupt.json");
    await writeFile(file, "{ not json", "utf8");
    const store = new FileNonceStore(file);

    await expect(store.consume(randomNonce(), 60_000)).rejects.toThrow(
      /not valid JSON/,
    );
    await expect(store.getMeta(randomNonce())).rejects.toThrow(/not valid JSON/);
    await expect(store.count()).rejects.toThrow(/not valid JSON/);
  });

  it("fails closed when the store file has an unexpected shape", async () => {
    const file = join(dir, "bad-shape.json");
    await writeFile(file, JSON.stringify({ hello: "world" }), "utf8");
    const store = new FileNonceStore(file);

    await expect(store.consume(randomNonce(), 60_000)).rejects.toThrow(
      /unexpected shape/,
    );
  });

  it("treats an empty file as an empty store", async () => {
    const file = join(dir, "empty.json");
    await writeFile(file, "   \n", "utf8");
    const store = new FileNonceStore(file);
    expect(await store.count()).toBe(0);
    expect(await store.consume(randomNonce(), 60_000)).toBe(true);
  });
});

// ============================================================================
// Fake Redis server (RESP2 over TCP) for RedisNonceStore tests
// ============================================================================

const CRLF = "\r\n";
const simple = (s: string) => `+${s}${CRLF}`;
const errorReply = (s: string) => `-${s}${CRLF}`;
const bulk = (s: string | null) =>
  s === null ? `$-1${CRLF}` : `$${Buffer.byteLength(s)}${CRLF}${s}${CRLF}`;

/** Parse a RESP array-of-bulk-strings command from the head of `buf`. */
function parseCommand(
  buf: Buffer,
  offset: number,
): { value: string[]; next: number } | null {
  if (buf.length <= offset || buf[offset] !== 0x2a) return null;
  const lineEnd = buf.indexOf("\r\n", offset);
  if (lineEnd === -1) return null;
  const count = Number(buf.toString("utf8", offset + 1, lineEnd));
  let cursor = lineEnd + 2;
  const items: string[] = [];
  for (let i = 0; i < count; i++) {
    if (buf.length <= cursor || buf[cursor] !== 0x24) return null;
    const le = buf.indexOf("\r\n", cursor);
    if (le === -1) return null;
    const len = Number(buf.toString("utf8", cursor + 1, le));
    const start = le + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    items.push(buf.toString("utf8", start, end));
    cursor = end + 2;
  }
  return { value: items, next: cursor };
}

class FakeRedisServer {
  port = 0;
  readonly store = new Map<string, { value: string; expiresAt: number }>();
  readonly commands: string[][] = [];
  readonly sockets = new Set<net.Socket>();
  /** Destroy the connection after this many commands (0 = never). */
  dropAfterCommands = 0;
  private server: net.Server | undefined;
  private connections = 0;

  constructor(private readonly password?: string) {}

  async start(): Promise<number> {
    this.server = net.createServer((socket) => this.onConnection(socket));
    await new Promise<void>((resolve) =>
      this.server!.listen(0, "127.0.0.1", () => resolve()),
    );
    const address = this.server.address();
    this.port = typeof address === "object" && address ? address.port : 0;
    return this.port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }

  private onConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    this.connections += 1;
    const connIndex = this.connections;
    let handled = 0;
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const parsed = parseCommand(buffer, 0);
        if (!parsed) break;
        buffer = buffer.subarray(parsed.next);
        const reply = this.handle(parsed.value);
        handled += 1;
        const shouldDrop =
          this.dropAfterCommands > 0 && connIndex === 1 && handled >= this.dropAfterCommands;
        if (reply !== null) {
          socket.write(reply, () => {
            if (shouldDrop) socket.end();
          });
        } else if (shouldDrop) {
          socket.end();
        }
      }
    });
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => this.sockets.delete(socket));
  }

  private live(key: string): { value: string; expiresAt: number } | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  private handle(cmd: string[]): string | null {
    this.commands.push(cmd);
    const name = (cmd[0] ?? "").toUpperCase();
    switch (name) {
      case "AUTH":
        if (this.password && cmd[cmd.length - 1] === this.password) {
          return simple("OK");
        }
        return errorReply("WRONGPASS invalid username-password pair");
      case "SELECT":
        return simple("OK");
      case "PING":
        return simple("PONG");
      case "QUIT":
        return simple("OK");
      case "SET": {
        const key = cmd[1];
        const value = cmd[2];
        const flags = cmd.slice(3).map((f) => f.toUpperCase());
        const nx = flags.includes("NX");
        let px: number | undefined;
        const pxIdx = flags.indexOf("PX");
        if (pxIdx >= 0) px = Number(cmd[3 + pxIdx + 1]);
        if (nx && this.live(key)) return bulk(null);
        this.store.set(key, {
          value,
          expiresAt: px ? Date.now() + px : Number.POSITIVE_INFINITY,
        });
        return simple("OK");
      }
      case "GET": {
        const entry = this.live(cmd[1]);
        return bulk(entry ? entry.value : null);
      }
      case "SCAN": {
        const matchIdx = cmd.findIndex((c) => c.toUpperCase() === "MATCH");
        const pattern = matchIdx >= 0 ? cmd[matchIdx + 1] : "*";
        const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
        const keys = [...this.store.keys()].filter(
          (k) => this.live(k) !== undefined && k.startsWith(prefix),
        );
        // Real Redis replies with [cursor, [keys...]] (nested array).
        return `*2${CRLF}${bulk("0")}*${keys.length}${CRLF}${keys
          .map(bulk)
          .join("")}`;
      }
      default:
        return errorReply(`ERR unknown command '${cmd[0]}'`);
    }
  }
}

// ============================================================================
// RedisNonceStore
// ============================================================================

describe("RedisNonceStore", () => {
  const server = new FakeRedisServer();
  const stores: Array<{ close(): Promise<void> }> = [];

  const newStore = (keyPrefix?: string) => {
    const store = new RedisNonceStore(
      `redis://127.0.0.1:${server.port}`,
      keyPrefix ? { keyPrefix } : undefined,
    );
    stores.push(store);
    return store;
  };

  beforeAll(async () => {
    await server.start();
  });

  afterAll(async () => {
    await Promise.all(stores.map((s) => s.close().catch(() => {})));
    await server.stop();
  });

  it("accepts a nonce once and rejects replays with SET ... NX PX", async () => {
    const store = newStore("test:nx:");
    const key = randomNonce();
    server.commands.length = 0;

    expect(store.kind).toBe("redis");
    expect(await store.consume(key, 60_000, META)).toBe(true);
    expect(await store.consume(key, 60_000, META)).toBe(false);

    const set = server.commands.find((c) => c[0] === "SET")!;
    expect(set[0]).toBe("SET");
    expect(set[1]).toBe(`test:nx:${key}`);
    expect(set.slice(3).map((f) => f.toUpperCase())).toEqual(["NX", "PX", "60000"]);
    expect(JSON.parse(set[2])).toEqual({ meta: META });
  });

  it("round-trips metadata and counts keys by prefix", async () => {
    const prefix = `test:meta:${Date.now()}:`;
    const store = newStore(prefix);
    const key = randomNonce();

    await store.consume(key, 60_000, META);
    expect(await store.getMeta(key)).toEqual(META);
    expect(await store.getMeta(randomNonce())).toBeUndefined();
    expect(await store.count()).toBe(1);

    // Another prefix must not see these keys.
    const other = newStore(`test:other:${Date.now()}:`);
    expect(await other.count()).toBe(0);
    expect(await other.getMeta(key)).toBeUndefined();
  });

  it("returns undefined metadata when the value has none", async () => {
    const store = newStore(`test:nometa:${Date.now()}:`);
    const key = randomNonce();
    await store.consume(key, 60_000);
    expect(await store.getMeta(key)).toBeUndefined();
  });

  it("honours the Redis TTL (expired keys can be consumed again)", async () => {
    const store = newStore(`test:ttl:${Date.now()}:`);
    const key = randomNonce();
    expect(await store.consume(key, 25, META)).toBe(true);
    await sleep(60);
    expect(await store.getMeta(key)).toBeUndefined();
    expect(await store.count()).toBe(0);
    expect(await store.consume(key, 60_000)).toBe(true);
  });

  it("reconnects transparently after the server drops the connection", async () => {
    const store = newStore(`test:reconnect:${Date.now()}:`);
    const first = randomNonce();
    server.dropAfterCommands = 1;

    expect(await store.consume(first, 60_000, META)).toBe(true);
    await sleep(30); // let the server-side close land

    server.dropAfterCommands = 0;
    const second = randomNonce();
    expect(await store.consume(second, 60_000, META)).toBe(true);
    expect(await store.getMeta(second)).toEqual(META);
    expect(await store.consume(first, 60_000)).toBe(false);
  });

  it("authenticates and selects the database from REDIS_URL", async () => {
    const authServer = new FakeRedisServer("s3cret");
    const port = await authServer.start();
    const store = new RedisNonceStore(`redis://:s3cret@127.0.0.1:${port}/3`, {
      keyPrefix: "auth:test:",
    });
    try {
      expect(await store.consume(randomNonce(), 60_000, META)).toBe(true);
      const names = authServer.commands.map((c) => c[0]);
      expect(names).toContain("AUTH");
      expect(authServer.commands.find((c) => c[0] === "AUTH")!.slice(1)).toEqual([
        "s3cret",
      ]);
      expect(authServer.commands.find((c) => c[0] === "SELECT")!.slice(1)).toEqual([
        "3",
      ]);
    } finally {
      await store.close();
      await authServer.stop();
    }
  });

  it("supports username + password authentication", async () => {
    const authServer = new FakeRedisServer("pw2");
    const port = await authServer.start();
    const store = new RedisNonceStore(
      `redis://jiuku:pw2@127.0.0.1:${port}/0`,
      { keyPrefix: "acl:test:" },
    );
    try {
      expect(await store.consume(randomNonce(), 60_000)).toBe(true);
      expect(
        authServer.commands.find((c) => c[0] === "AUTH")!.slice(1),
      ).toEqual(["jiuku", "pw2"]);
      // db 0 -> no SELECT needed.
      expect(authServer.commands.some((c) => c[0] === "SELECT")).toBe(false);
    } finally {
      await store.close();
      await authServer.stop();
    }
  });

  it("fails loudly on a bad password", async () => {
    const authServer = new FakeRedisServer("right");
    const port = await authServer.start();
    const store = new RedisNonceStore(`redis://:wrong@127.0.0.1:${port}`, {
      keyPrefix: "bad-auth:",
    });
    try {
      await expect(store.consume(randomNonce(), 60_000)).rejects.toThrow(
        /AUTH failed/,
      );
    } finally {
      await store.close();
      await authServer.stop();
    }
  });

  it("rejects a non-redis URL", () => {
    expect(() => new RedisNonceStore("http://127.0.0.1:6379")).toThrow(
      /redis:\/\/ or rediss:\/\//,
    );
  });

  it("is safe to close repeatedly", async () => {
    const store = newStore("test:close:");
    await store.close();
    await store.close();
  });
});

// ============================================================================
// Config parsing + facade + HTTP integration
// ============================================================================

describe("parseNonceStoreKind", () => {
  it("defaults to memory when unset or blank", () => {
    expect(parseNonceStoreKind(undefined)).toBe("memory");
    expect(parseNonceStoreKind("")).toBe("memory");
    expect(parseNonceStoreKind("  ")).toBe("memory");
    expect(parseNonceStoreKind("MEMORY")).toBe("memory");
    expect(parseNonceStoreKind("mem")).toBe("memory");
  });

  it("accepts file and redis case-insensitively", () => {
    expect(parseNonceStoreKind("file")).toBe("file");
    expect(parseNonceStoreKind(" File ")).toBe("file");
    expect(parseNonceStoreKind("redis")).toBe("redis");
    expect(parseNonceStoreKind("Redis")).toBe("redis");
  });

  it("throws on an unknown backend so typos never fall back to memory", () => {
    expect(() => parseNonceStoreKind("mongo")).toThrow(/Invalid NONCE_STORE/);
    expect(() => parseNonceStoreKind("files")).toThrow(/Invalid NONCE_STORE/);
  });
});

describe("nonce facade and HTTP routes with a file-backed store", () => {
  let dir: string;
  let upstreamServer: ServerType | undefined;
  const account = privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  );

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "jiuku-nonce-app-"));
    const upstreamApp = new Hono();
    upstreamApp.post("/v1/query", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { indicator?: string };
      return c.json({
        ok: true,
        simulated: true,
        query: { indicator: body.indicator ?? "hba1c" },
        result: { value: 7.2 },
      });
    });
    await new Promise<void>((resolve) => {
      upstreamServer = serve({ fetch: upstreamApp.fetch, port: 0 }, (info) => {
        config.upstreamUrl = `http://127.0.0.1:${info.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await closeNonceStore();
  });

  afterAll(async () => {
    await closeNonceStore();
    await new Promise<void>((resolve) => {
      if (!upstreamServer) return resolve();
      upstreamServer.close(() => resolve());
    });
    await rm(dir, { recursive: true, force: true });
  });

  async function signPayment(value = "10000") {
    const authorization = {
      from: account.address,
      to: process.env.PAY_TO!,
      value,
      validAfter: "0",
      validBefore: String(Math.floor(Date.now() / 1000) + 300),
      nonce: randomNonce(),
    };
    const signature = await account.signTypedData({
      domain: {
        name: process.env.ASSET_NAME!,
        version: process.env.ASSET_VERSION!,
        chainId: Number(process.env.CHAIN_ID),
        verifyingContract: process.env.ASSET_ADDRESS as `0x${string}`,
      },
      primaryType: "TransferWithAuthorization",
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      message: {
        from: authorization.from as `0x${string}`,
        to: authorization.to as `0x${string}`,
        value: authorization.value,
        validAfter: authorization.validAfter,
        validBefore: authorization.validBefore,
        nonce: authorization.nonce as `0x${string}`,
      },
    });
    return {
      signature,
      authorization,
      header: Buffer.from(JSON.stringify({ signature, authorization })).toString(
        "base64",
      ),
    };
  }

  const paidQuery = (header: string) =>
    app.request("/v1/query", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": header,
      },
      body: JSON.stringify({ indicator: "hba1c" }),
    });

  it("defaults to the memory store when NONCE_STORE is unset", () => {
    expect(config.nonceStore).toBe("memory");
    expect(getNonceStore().kind).toBe("memory");
  });

  it("routes consumeNonce / getNonceMeta / nonceCount through the active store", async () => {
    const file = join(dir, "facade.json");
    setNonceStore(new FileNonceStore(file));
    const nonce = randomNonce();

    expect(await consumeNonce(nonce, META)).toBe(true);
    expect(await consumeNonce(nonce, META)).toBe(false);
    expect(await getNonceMeta(nonce)).toEqual(META);
    expect(await getNonceMeta(nonce.toUpperCase().replace("0X", "0x"))).toEqual(META);
    expect(await nonceCount()).toBe(1);

    const onDisk = JSON.parse(await readFile(file, "utf8"));
    expect(onDisk.nonces[nonce].meta).toEqual(META);
  });

  it("persists a paid query's nonce to disk and rejects a replay after restart", async () => {
    const file = join(dir, "http-restart.json");
    const store = new FileNonceStore(file);
    setNonceStore(store);
    const payment = await signPayment();

    const first = await paidQuery(payment.header);
    expect(first.status).toBe(200);
    const receipt = JSON.parse(first.headers.get("x-payment-receipt")!);
    expect(receipt.nonce).toBe(payment.authorization.nonce);

    // The nonce + its quote were written to the file.
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    expect(onDisk.nonces[payment.authorization.nonce]).toBeTruthy();
    expect(onDisk.nonces[payment.authorization.nonce].meta.priceBaseUnits).toBe(
      "10000",
    );

    // Simulated restart: new store instance on the same file, same signed
    // authorization replayed -> rejected before reaching the upstream.
    await closeNonceStore();
    setNonceStore(new FileNonceStore(file));
    const replay = await paidQuery(payment.header);
    expect(replay.status).toBe(402);
    const body = await replay.json();
    expect(body.error).toContain("replay");
  });

  it("healthz reports the active nonce store and live count", async () => {
    setNonceStore(new FileNonceStore(join(dir, "healthz.json")));
    const payment = await signPayment();
    expect((await paidQuery(payment.header)).status).toBe(200);

    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nonceStore).toBe("file");
    expect(body.noncesTracked).toBe(1);
  });

  it("closeNonceStore resets the facade to the config-selected store", async () => {
    setNonceStore(new MemoryNonceStore());
    expect(getNonceStore().kind).toBe("memory");
    await closeNonceStore();
    expect(getNonceStore().kind).toBe(config.nonceStore);
  });

  it("fails closed when the nonce store cannot be read", async () => {
    // A directory where the JSON file should be -> read fails (EISDIR/EPERM).
    const badDir = join(dir, "is-a-directory");
    await mkdir(badDir, { recursive: true });
    setNonceStore(new FileNonceStore(badDir));
    const payment = await signPayment();
    // Either the handler throws or Hono turns it into a 5xx — never a 200.
    let status = 0;
    try {
      status = (await paidQuery(payment.header)).status;
    } catch {
      status = 500;
    }
    expect(status).toBeGreaterThanOrEqual(500);
  });
});
