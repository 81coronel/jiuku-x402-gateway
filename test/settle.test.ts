import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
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
process.env.SETTLE_MODE = "facilitator";

const { config } = await import("../src/config.js");
const { app } = await import("../src/app.js");
const { settlementCount } = await import("../src/payment/settle.js");

const account = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);

type FacilitatorBehavior = "ok" | "transaction-field" | "reject" | "error" | "no-tx";
let behavior: FacilitatorBehavior = "ok";
const settleCalls: Array<Record<string, any>> = [];
const TX_HASH = "0x" + "ab".repeat(32);

// ---- fake facilitator ------------------------------------------------------

const facilitatorApp = new Hono();
facilitatorApp.post("/verify", (c) => c.json({ isValid: true }));
facilitatorApp.post("/settle", async (c) => {
  const body = (await c.req.json()) as Record<string, any>;
  settleCalls.push(body);
  if (behavior === "error") {
    return c.json({ error: "facilitator exploded" }, 500);
  }
  if (behavior === "reject") {
    return c.json({ success: false, errorReason: "authorization already used" });
  }
  if (behavior === "no-tx") {
    return c.json({ success: true });
  }
  if (behavior === "transaction-field") {
    return c.json({ success: true, transaction: TX_HASH, network: "kite-testnet" });
  }
  return c.json({ success: true, txHash: TX_HASH, network: "kite-testnet" });
});

// ---- fake upstream (Jiuku query service) -----------------------------------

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

let facilitatorServer: ServerType | undefined;
let upstreamServer: ServerType | undefined;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    facilitatorServer = serve({ fetch: facilitatorApp.fetch, port: 0 }, (info) => {
      config.facilitatorUrl = `http://127.0.0.1:${info.port}`;
      resolve();
    });
  });
  await new Promise<void>((resolve) => {
    upstreamServer = serve({ fetch: upstreamApp.fetch, port: 0 }, (info) => {
      config.upstreamUrl = `http://127.0.0.1:${info.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (!facilitatorServer) return resolve();
    facilitatorServer.close(() => resolve());
  });
  await new Promise<void>((resolve) => {
    if (!upstreamServer) return resolve();
    upstreamServer.close(() => resolve());
  });
});

beforeEach(() => {
  behavior = "ok";
  settleCalls.length = 0;
});

// ---- helpers ---------------------------------------------------------------

async function signPayment(overrides: Partial<{
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}> = {}) {
  const authorization = {
    from: account.address,
    to: process.env.PAY_TO!,
    value: "10000",
    validAfter: "0",
    validBefore: String(Math.floor(Date.now() / 1000) + 300),
    nonce:
      "0x" +
      Array.from({ length: 64 }, () =>
        "0123456789abcdef"[Math.floor(Math.random() * 16)],
      ).join(""),
    ...overrides,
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

  return { signature, authorization };
}

function encodePayment(payment: { signature: string; authorization: unknown }) {
  return Buffer.from(JSON.stringify(payment)).toString("base64");
}

function postSettle(header: string) {
  return app.request("/v1/settle", {
    method: "POST",
    headers: { "PAYMENT-SIGNATURE": header },
  });
}

// ---- tests -----------------------------------------------------------------

describe("POST /v1/settle", () => {
  it("settles a valid payment via the facilitator and returns the tx hash", async () => {
    const payment = await signPayment();
    const res = await postSettle(encodePayment(payment));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.txHash).toBe(TX_HASH);
    expect(body.alreadySettled).toBe(false);
    expect(body.payer.toLowerCase()).toBe(account.address.toLowerCase());
    expect(body.amount).toBe("10000");
    expect(body.nonce).toBe(payment.authorization.nonce);
    expect(body.network).toBe("kite-testnet");
    expect(body.chainId).toBe(2368);

    // Receipt header mirrors the JSON body.
    const receiptHeader = res.headers.get("x-settlement-receipt");
    expect(receiptHeader).toBeTruthy();
    expect(JSON.parse(receiptHeader!).txHash).toBe(TX_HASH);

    // Facilitator was called once with the x402 settle payload.
    expect(settleCalls).toHaveLength(1);
    expect(settleCalls[0].x402Version).toBe(1);
    expect(settleCalls[0].scheme).toBe("exact");
    expect(settleCalls[0].network).toBe("kite-testnet");
    expect(settleCalls[0].payment.signature).toBe(payment.signature);
    expect(settleCalls[0].payment.authorization.nonce).toBe(
      payment.authorization.nonce,
    );
  });

  it("is idempotent: repeated settle for the same nonce does not broadcast twice", async () => {
    const payment = await signPayment();
    const header = encodePayment(payment);

    const first = await postSettle(header);
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.alreadySettled).toBe(false);

    const second = await postSettle(header);
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.alreadySettled).toBe(true);
    expect(secondBody.txHash).toBe(firstBody.txHash);
    expect(settleCalls).toHaveLength(1);
  });

  it("accepts the payment signature in the JSON body as well as the header", async () => {
    const payment = await signPayment();
    const res = await app.request("/v1/settle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentSignature: encodePayment(payment) }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.txHash).toBe(TX_HASH);
  });

  it("rejects an underpaid authorization with 402 and never calls the facilitator", async () => {
    const payment = await signPayment({ value: "5000" });
    const res = await postSettle(encodePayment(payment));
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.reason).toContain("below price");
    expect(settleCalls).toHaveLength(0);
  });

  it("rejects a payment to the wrong recipient with 402", async () => {
    const payment = await signPayment({
      to: "0x2222222222222222222222222222222222222222",
    });
    const res = await postSettle(encodePayment(payment));
    expect(res.status).toBe(402);
    expect(settleCalls).toHaveLength(0);
  });

  it("returns 400 when the PAYMENT-SIGNATURE is missing", async () => {
    const res = await app.request("/v1/settle", { method: "POST" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("PAYMENT-SIGNATURE");
  });

  it("returns 400 when the PAYMENT-SIGNATURE is malformed", async () => {
    const res = await postSettle("not-base64-json!!!");
    expect(res.status).toBe(400);
    expect(settleCalls).toHaveLength(0);
  });

  it("surfaces a facilitator rejection as 502 and allows a later retry", async () => {
    const payment = await signPayment();
    const header = encodePayment(payment);

    behavior = "reject";
    const failed = await postSettle(header);
    expect(failed.status).toBe(502);
    const failedBody = await failed.json();
    expect(failedBody.reason).toContain("authorization already used");
    expect(failed.headers.get("x-settlement-error")).toContain(
      "authorization already used",
    );

    // Failed settlements are not recorded -> retry after recovery succeeds.
    behavior = "ok";
    const retried = await postSettle(header);
    expect(retried.status).toBe(200);
    const retriedBody = await retried.json();
    expect(retriedBody.txHash).toBe(TX_HASH);
    expect(retriedBody.alreadySettled).toBe(false);
    expect(settleCalls).toHaveLength(2);
  });

  it("maps a facilitator HTTP error to 502", async () => {
    const payment = await signPayment();
    behavior = "error";
    const res = await postSettle(encodePayment(payment));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.reason).toContain("facilitator settle 500");
  });

  it("accepts a facilitator response that uses `transaction` instead of `txHash`", async () => {
    const payment = await signPayment();
    behavior = "transaction-field";
    const res = await postSettle(encodePayment(payment));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.txHash).toBe(TX_HASH);
  });

  it("rejects a facilitator success response without a transaction hash", async () => {
    const payment = await signPayment();
    behavior = "no-tx";
    const res = await postSettle(encodePayment(payment));
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.reason).toContain("no transaction hash");
  });

  it("returns 501 when settlement is disabled", async () => {
    const payment = await signPayment();
    const previous = config.settleMode;
    config.settleMode = "disabled";
    try {
      const res = await postSettle(encodePayment(payment));
      expect(res.status).toBe(501);
      const body = await res.json();
      expect(body.error).toBe("settlement disabled");
      expect(settleCalls).toHaveLength(0);
    } finally {
      config.settleMode = previous;
    }
  });
});

describe("GET /v1/settle/:nonce", () => {
  it("returns the settlement record for a settled nonce", async () => {
    const payment = await signPayment();
    const settleRes = await postSettle(encodePayment(payment));
    expect(settleRes.status).toBe(200);

    const res = await app.request(`/v1/settle/${payment.authorization.nonce}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.txHash).toBe(TX_HASH);
    expect(body.nonce).toBe(payment.authorization.nonce);
  });

  it("returns 404 for an unknown nonce", async () => {
    const res = await app.request("/v1/settle/0x" + "00".repeat(32));
    expect(res.status).toBe(404);
  });
});

describe("settlement alongside the monetized query route", () => {
  it("keeps /v1/query behind the 402 paywall", async () => {
    const res = await app.request("/v1/query", { method: "POST" });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.accepts[0].maxAmountRequired).toBe("10000");
  });

  it("query receipt carries the nonce, which can then be settled on-chain", async () => {
    const payment = await signPayment();
    const header = encodePayment(payment);

    const queryRes = await app.request("/v1/query", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "PAYMENT-SIGNATURE": header,
      },
      body: JSON.stringify({ indicator: "hba1c" }),
    });
    expect(queryRes.status).toBe(200);
    const receipt = JSON.parse(queryRes.headers.get("x-payment-receipt")!);
    expect(receipt.nonce).toBe(payment.authorization.nonce);
    expect(receipt.payer.toLowerCase()).toBe(account.address.toLowerCase());

    const settleRes = await postSettle(header);
    expect(settleRes.status).toBe(200);
    const settled = await settleRes.json();
    expect(settled.txHash).toBe(TX_HASH);
    expect(settled.nonce).toBe(payment.authorization.nonce);
    expect(settlementCount()).toBeGreaterThan(0);
  });

  it("healthz exposes the settlement mode and counters", async () => {
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.settleMode).toBe("facilitator");
    expect(typeof body.settlements).toBe("number");
  });
});
