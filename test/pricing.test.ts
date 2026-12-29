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
// Tiers: default $0.01, /v1/query endpoint $0.02, hba1c $0.05, ldl_c $0.03.
process.env.PRICING_TIERS =
  "default=0.01, indicator:hba1c=0.05, indicator:ldl_c=0.03, endpoint:/v1/query=0.02";

const { config } = await import("../src/config.js");
const { app } = await import("../src/app.js");
const {
  parsePricingTiers,
  resolvePrice,
  quotePrice,
  usdToBaseUnits,
  extractIndicator,
  describeQuote,
  pricingTable,
} = await import("../src/pricing.js");
const { consumeNonce, getNonceMeta } = await import("../src/payment/nonce.js");

const account = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const TX_HASH = "0x" + "cd".repeat(32);

// ---- fake upstream (any method / path) -------------------------------------

const upstreamApp = new Hono();
upstreamApp.all("*", async (c) => {
  let query: unknown;
  if (c.req.method !== "GET") {
    query = await c.req.json().catch(() => undefined);
  }
  return c.json({
    ok: true,
    simulated: true,
    path: new URL(c.req.url).pathname,
    query,
    result: { value: 7.2 },
  });
});

// ---- fake facilitator -------------------------------------------------------

const settleCalls: Array<Record<string, any>> = [];
const facilitatorApp = new Hono();
facilitatorApp.post("/verify", (c) => c.json({ isValid: true }));
facilitatorApp.post("/settle", async (c) => {
  settleCalls.push((await c.req.json()) as Record<string, any>);
  return c.json({ success: true, txHash: TX_HASH, network: "kite-testnet" });
});

let upstreamServer: ServerType | undefined;
let facilitatorServer: ServerType | undefined;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    upstreamServer = serve({ fetch: upstreamApp.fetch, port: 0 }, (info) => {
      config.upstreamUrl = `http://127.0.0.1:${info.port}`;
      resolve();
    });
  });
  await new Promise<void>((resolve) => {
    facilitatorServer = serve({ fetch: facilitatorApp.fetch, port: 0 }, (info) => {
      config.facilitatorUrl = `http://127.0.0.1:${info.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (!upstreamServer) return resolve();
    upstreamServer.close(() => resolve());
  });
  await new Promise<void>((resolve) => {
    if (!facilitatorServer) return resolve();
    facilitatorServer.close(() => resolve());
  });
});

beforeEach(() => {
  settleCalls.length = 0;
});

// ---- helpers ---------------------------------------------------------------

function randomNonce(): `0x${string}` {
  return (
    "0x" +
    Array.from({ length: 64 }, () =>
      "0123456789abcdef"[Math.floor(Math.random() * 16)],
    ).join("")
  );
}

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
    nonce: randomNonce(),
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

function decodeChallengeHeader(header: string) {
  return JSON.parse(Buffer.from(header, "base64").toString("utf8"));
}

function postQuery(
  body: Record<string, unknown>,
  options: { paymentHeader?: string; query?: string } = {},
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (options.paymentHeader) {
    headers["PAYMENT-SIGNATURE"] = options.paymentHeader;
  }
  const path = `/v1/query${options.query ? `?${options.query}` : ""}`;
  return app.request(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

// ---- unit: tier parsing ----------------------------------------------------

describe("parsePricingTiers", () => {
  it("falls back to the flat PRICE_USD default when PRICING_TIERS is unset", () => {
    for (const raw of [undefined, "", "   "]) {
      const tiers = parsePricingTiers(raw, 0.01);
      expect(tiers).toEqual({ defaultUsd: 0.01, indicators: {}, endpoints: {} });
    }
  });

  it("parses default, indicator and endpoint entries", () => {
    const tiers = parsePricingTiers(
      "default=0.02, indicator:HBA1C=0.05, indicator:ldl_c=0.03, endpoint:v1/query=0.02, endpoint:/v1/quote=0.04",
      0.01,
    );
    expect(tiers.defaultUsd).toBe(0.02);
    expect(tiers.indicators).toEqual({ hba1c: 0.05, ldl_c: 0.03 });
    expect(tiers.endpoints).toEqual({
      "/v1/query": 0.02,
      "/v1/quote": 0.04,
    });
  });

  it("ignores blank entries and trailing commas", () => {
    const tiers = parsePricingTiers("indicator:bmi=0.02, ,", 0.01);
    expect(tiers.indicators).toEqual({ bmi: 0.02 });
    expect(tiers.defaultUsd).toBe(0.01);
  });

  it("rejects malformed entries so the gateway fails fast at boot", () => {
    expect(() => parsePricingTiers("garbage", 0.01)).toThrow(
      /Invalid PRICING_TIERS entry/,
    );
    expect(() => parsePricingTiers("default=", 0.01)).toThrow(
      /Invalid PRICING_TIERS entry/,
    );
    expect(() => parsePricingTiers("hba1c=0.05", 0.01)).toThrow(
      /Invalid PRICING_TIERS key/,
    );
    expect(() => parsePricingTiers("indicator:hba1c=abc", 0.01)).toThrow(
      /Invalid price/,
    );
    expect(() => parsePricingTiers("indicator:hba1c=-1", 0.01)).toThrow(
      /Invalid price/,
    );
    expect(() => parsePricingTiers("indicator:hba1c=0", 0.01)).toThrow(
      /Invalid price/,
    );
    expect(() => parsePricingTiers("cohort:t2dm=0.02", 0.01)).toThrow(
      /Unknown PRICING_TIERS key/,
    );
  });
});

describe("resolvePrice / quotePrice", () => {
  const tiers = parsePricingTiers(
    "default=0.01, indicator:hba1c=0.05, indicator:ldl_c=0.03, endpoint:/v1/query=0.02",
    0.01,
  );

  it("prefers the indicator tier over the endpoint tier", () => {
    expect(
      resolvePrice(tiers, { endpoint: "/v1/query", indicator: "hba1c" }),
    ).toEqual({ priceUsd: 0.05, tier: "indicator" });
  });

  it("matches indicator names case-insensitively", () => {
    expect(
      resolvePrice(tiers, { endpoint: "/v1/query", indicator: "HBA1C" }),
    ).toEqual({ priceUsd: 0.05, tier: "indicator" });
  });

  it("falls back to the endpoint tier when the indicator has no rule", () => {
    expect(
      resolvePrice(tiers, { endpoint: "/v1/query", indicator: "bmi" }),
    ).toEqual({ priceUsd: 0.02, tier: "endpoint" });
    expect(resolvePrice(tiers, { endpoint: "/v1/query" })).toEqual({
      priceUsd: 0.02,
      tier: "endpoint",
    });
  });

  it("falls back to the default tier when nothing matches", () => {
    expect(resolvePrice(tiers, { endpoint: "/v1/other" })).toEqual({
      priceUsd: 0.01,
      tier: "default",
    });
    expect(resolvePrice(tiers, {})).toEqual({
      priceUsd: 0.01,
      tier: "default",
    });
  });

  it("quotes the tier price in asset base units", () => {
    const quote = quotePrice(tiers, 6, {
      endpoint: "/v1/query",
      indicator: "HBA1C",
    });
    expect(quote.priceUsd).toBe(0.05);
    expect(quote.priceBaseUnits).toBe(50000n);
    expect(quote.tier).toBe("indicator");
    expect(quote.indicator).toBe("hba1c");

    expect(
      quotePrice(tiers, 8, { endpoint: "/v1/query", indicator: "hba1c" })
        .priceBaseUnits,
    ).toBe(5000000n);
  });

  it("converts USD to base units and rejects invalid amounts", () => {
    expect(usdToBaseUnits(0.01, 6)).toBe(10000n);
    expect(usdToBaseUnits(0.05, 6)).toBe(50000n);
    expect(usdToBaseUnits(0.000001, 6)).toBe(1n);
    expect(() => usdToBaseUnits(0, 6)).toThrow(/Invalid price/);
    expect(() => usdToBaseUnits(-1, 6)).toThrow(/Invalid price/);
    expect(() => usdToBaseUnits(Number.NaN, 6)).toThrow(/Invalid price/);
  });

  it("describes the matched tier in the 402 challenge description", () => {
    expect(
      describeQuote(
        quotePrice(tiers, 6, { endpoint: "/v1/query", indicator: "hba1c" }),
      ),
    ).toContain('indicator "hba1c" tier');
    expect(
      describeQuote(quotePrice(tiers, 6, { endpoint: "/v1/query" })),
    ).toContain("endpoint /v1/query tier");
    expect(describeQuote(quotePrice(tiers, 6, {}))).not.toContain("tier)");
  });

  it("builds a machine-readable pricing table", () => {
    const table = pricingTable(tiers, 6);
    expect(table.default).toEqual({ priceUsd: 0.01, priceBaseUnits: "10000" });
    expect(table.endpoints["/v1/query"]).toEqual({
      priceUsd: 0.02,
      priceBaseUnits: "20000",
    });
    expect(table.indicators.hba1c).toEqual({
      priceUsd: 0.05,
      priceBaseUnits: "50000",
    });
    expect(table.precedence).toEqual(["indicator", "endpoint", "default"]);
  });
});

describe("extractIndicator", () => {
  const json = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;

  it("reads the indicator from a JSON body", () => {
    expect(extractIndicator(undefined, json({ indicator: " hba1c " }))).toBe(
      "hba1c",
    );
  });

  it("falls back to the query string when the body has no indicator", () => {
    expect(extractIndicator("ldl_c", json({ cohort: "t2dm-adult" }))).toBe(
      "ldl_c",
    );
    expect(extractIndicator("ldl_c", undefined)).toBe("ldl_c");
  });

  it("prefers the body indicator over the query string", () => {
    expect(extractIndicator("ldl_c", json({ indicator: "hba1c" }))).toBe(
      "hba1c",
    );
  });

  it("ignores non-JSON bodies and non-string indicator values", () => {
    const raw = new TextEncoder().encode("not json").buffer as ArrayBuffer;
    expect(extractIndicator("bmi", raw)).toBe("bmi");
    expect(extractIndicator("bmi", json({ indicator: 42 }))).toBe("bmi");
    expect(extractIndicator(undefined, json({ indicator: "   " }))).toBe(
      undefined,
    );
    expect(extractIndicator(undefined, json(["hba1c"]))).toBe(undefined);
    expect(extractIndicator(undefined, undefined)).toBe(undefined);
  });
});

describe("nonce metadata", () => {
  it("records the price quote when a nonce is consumed", async () => {
    const nonce = randomNonce();
    const meta = {
      priceBaseUnits: "50000",
      tier: "indicator",
      endpoint: "/v1/query",
      indicator: "hba1c",
    };
    expect(await consumeNonce(nonce, meta)).toBe(true);
    expect(await getNonceMeta(nonce)).toEqual(meta);
    expect(await getNonceMeta(nonce.toUpperCase().replace("0X", "0x"))).toEqual(meta);
    expect(await consumeNonce(nonce)).toBe(false);
  });

  it("returns undefined for an unknown nonce", async () => {
    expect(await getNonceMeta(randomNonce())).toBeUndefined();
  });
});

// ---- integration: 402 quotes and payment verification per tier -------------

describe("tiered pricing on /v1/*", () => {
  it("quotes the indicator tier on POST /v1/query", async () => {
    const res = await postQuery({ indicator: "hba1c", cohort: "t2dm-adult" });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.accepts[0].maxAmountRequired).toBe("50000");
    expect(body.accepts[0].description).toContain('indicator "hba1c" tier');

    const header = res.headers.get("payment-required");
    expect(header).toBeTruthy();
    expect(decodeChallengeHeader(header!).accepts[0].maxAmountRequired).toBe(
      "50000",
    );
  });

  it("quotes the endpoint tier when the indicator has no rule of its own", async () => {
    const ldl = await postQuery({ indicator: "ldl_c" });
    expect(ldl.status).toBe(402);
    expect((await ldl.json()).accepts[0].maxAmountRequired).toBe("30000");

    const bmi = await postQuery({ indicator: "bmi" });
    expect(bmi.status).toBe(402);
    const bmiBody = await bmi.json();
    expect(bmiBody.accepts[0].maxAmountRequired).toBe("20000");
    expect(bmiBody.accepts[0].description).toContain("endpoint /v1/query tier");
  });

  it("quotes the default tier on an endpoint without a rule", async () => {
    const res = await app.request("/v1/other");
    expect(res.status).toBe(402);
    expect((await res.json()).accepts[0].maxAmountRequired).toBe("10000");
  });

  it("reads the indicator from the query string on GET requests", async () => {
    const res = await app.request("/v1/query?indicator=hba1c");
    expect(res.status).toBe(402);
    expect((await res.json()).accepts[0].maxAmountRequired).toBe("50000");
  });

  it("prefers the body indicator over the query string", async () => {
    const res = await postQuery(
      { indicator: "hba1c" },
      { query: "indicator=ldl_c" },
    );
    expect(res.status).toBe(402);
    expect((await res.json()).accepts[0].maxAmountRequired).toBe("50000");
  });

  it("accepts a payment covering the indicator tier and records it in the receipt", async () => {
    const payment = await signPayment({ value: "50000" });
    const res = await postQuery(
      { indicator: "hba1c" },
      { paymentHeader: encodePayment(payment) },
    );
    expect(res.status).toBe(200);

    const receipt = JSON.parse(res.headers.get("x-payment-receipt")!);
    expect(receipt.amount).toBe("50000");
    expect(receipt.price).toBe("50000");
    expect(receipt.priceUsd).toBe(0.05);
    expect(receipt.tier).toBe("indicator");
    expect(receipt.indicator).toBe("hba1c");
    expect(receipt.nonce).toBe(payment.authorization.nonce);

    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.query).toEqual({ indicator: "hba1c" });
  });

  it("rejects the default price for an indicator-tier query", async () => {
    const payment = await signPayment({ value: "10000" });
    const res = await postQuery(
      { indicator: "hba1c" },
      { paymentHeader: encodePayment(payment) },
    );
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.reason).toContain("below price");
    expect(body.reason).toContain("need 50000");
    expect(res.headers.get("x-payment-error")).toContain("below price");
  });

  it("rejects the default price for an endpoint-tier query", async () => {
    const payment = await signPayment({ value: "10000" });
    const res = await postQuery(
      { indicator: "bmi" },
      { paymentHeader: encodePayment(payment) },
    );
    expect(res.status).toBe(402);
    expect((await res.json()).reason).toContain("need 20000");
  });

  it("accepts the endpoint tier price for an indicator without its own rule", async () => {
    const payment = await signPayment({ value: "20000" });
    const res = await postQuery(
      { indicator: "bmi" },
      { paymentHeader: encodePayment(payment) },
    );
    expect(res.status).toBe(200);
    const receipt = JSON.parse(res.headers.get("x-payment-receipt")!);
    expect(receipt.tier).toBe("endpoint");
    expect(receipt.price).toBe("20000");
    expect(receipt.indicator).toBe("bmi");
  });

  it("accepts the default price on an endpoint without a rule", async () => {
    const payment = await signPayment({ value: "10000" });
    const res = await app.request("/v1/other", {
      headers: { "PAYMENT-SIGNATURE": encodePayment(payment) },
    });
    expect(res.status).toBe(200);
    const receipt = JSON.parse(res.headers.get("x-payment-receipt")!);
    expect(receipt.tier).toBe("default");
    expect(receipt.price).toBe("10000");
  });

  it("still rejects replays of a tier-priced payment", async () => {
    const payment = await signPayment({ value: "50000" });
    const header = encodePayment(payment);
    const first = await postQuery({ indicator: "hba1c" }, { paymentHeader: header });
    expect(first.status).toBe(200);
    const second = await postQuery({ indicator: "hba1c" }, { paymentHeader: header });
    expect(second.status).toBe(402);
    expect((await second.json()).error).toContain("replay");
  });

  it("exposes GET /v1/pricing for free", async () => {
    const res = await app.request("/v1/pricing");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.asset).toBe(process.env.ASSET_ADDRESS);
    expect(body.assetDecimals).toBe(6);
    expect(body.default).toEqual({ priceUsd: 0.01, priceBaseUnits: "10000" });
    expect(body.endpoints["/v1/query"]).toEqual({
      priceUsd: 0.02,
      priceBaseUnits: "20000",
    });
    expect(body.indicators.hba1c).toEqual({
      priceUsd: 0.05,
      priceBaseUnits: "50000",
    });
    expect(body.indicators.ldl_c.priceBaseUnits).toBe("30000");
    expect(body.precedence).toEqual(["indicator", "endpoint", "default"]);
  });

  it("healthz summarises the configured pricing tiers", async () => {
    const res = await app.request("/healthz");
    const body = await res.json();
    expect(body.pricing.defaultUsd).toBe(0.01);
    expect(body.pricing.endpoints).toContain("/v1/query");
    expect(body.pricing.indicators).toEqual(
      expect.arrayContaining(["hba1c", "ldl_c"]),
    );
  });
});

// ---- integration: settlement honours the tier price ------------------------

describe("settlement with tiered pricing", () => {
  it("settles a query paid at the indicator tier using the recorded price", async () => {
    const payment = await signPayment({ value: "50000" });
    const header = encodePayment(payment);

    const queryRes = await postQuery({ indicator: "hba1c" }, { paymentHeader: header });
    expect(queryRes.status).toBe(200);

    const settleRes = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": header },
    });
    expect(settleRes.status).toBe(200);
    const body = await settleRes.json();
    expect(body.ok).toBe(true);
    expect(body.txHash).toBe(TX_HASH);
    expect(body.amount).toBe("50000");
    expect(settleCalls).toHaveLength(1);
  });

  it("re-verifies against the price recorded when the nonce was consumed", async () => {
    // Nonce was accepted for a 60000-base-unit quote; a 50000 authorization
    // must not settle afterwards.
    const payment = await signPayment({ value: "50000" });
    await consumeNonce(payment.authorization.nonce, {
      priceBaseUnits: "60000",
      tier: "indicator",
      endpoint: "/v1/query",
      indicator: "hba1c",
    });

    const res = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": encodePayment(payment) },
    });
    expect(res.status).toBe(402);
    expect((await res.json()).reason).toContain("need 60000");
    expect(settleCalls).toHaveLength(0);
  });

  it("falls back to the /v1/query endpoint tier when the nonce has no recorded price", async () => {
    const payment = await signPayment({ value: "10000" });
    const res = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": encodePayment(payment) },
    });
    expect(res.status).toBe(402);
    expect((await res.json()).reason).toContain("need 20000");
    expect(settleCalls).toHaveLength(0);
  });

  it("accepts the endpoint tier price when settling without a prior query", async () => {
    const payment = await signPayment({ value: "20000" });
    const res = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": encodePayment(payment) },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).txHash).toBe(TX_HASH);
  });

  it("honours an indicator supplied in the settle body for a never-seen nonce", async () => {
    const payment = await signPayment({ value: "20000" });
    const res = await app.request("/v1/settle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        paymentSignature: encodePayment(payment),
        indicator: "hba1c",
      }),
    });
    expect(res.status).toBe(402);
    expect((await res.json()).reason).toContain("need 50000");
    expect(settleCalls).toHaveLength(0);
  });
});
