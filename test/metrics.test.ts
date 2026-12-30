import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { privateKeyToAccount } from "viem/accounts";

// Configure the gateway BEFORE importing it (config reads env at load time).
process.env.PAY_TO = "0x1111111111111111111111111111111111111111";
process.env.PRICE_USD = "0.01";
process.env.PRICING_TIERS = "default=0.01,indicator:hba1c=0.05";
process.env.CHAIN_ID = "2368";
process.env.ASSET_ADDRESS = "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A";
process.env.ASSET_NAME = "pieUSD";
process.env.ASSET_VERSION = "1";
process.env.UPSTREAM_URL = "http://127.0.0.1:8090";
process.env.VERIFY_MODE = "local";
process.env.SETTLE_MODE = "facilitator";

const { config, parseBool } = await import("../src/config.js");
const { app } = await import("../src/app.js");
const {
  Counter,
  Histogram,
  MetricsRegistry,
  escapeLabelValue,
  formatNumber,
  httpRequests,
  malformedPayments,
  normalizeRejectReason,
  normalizeRoute,
  normalizeSettlementOutcome,
  paymentChallenges,
  paymentsRejected,
  paymentsVerified,
  queriesServed,
  registry,
  renderGauges,
  replaysRejected,
  resetMetrics,
  revenueBaseUnits,
  settlements,
  upstreamErrors,
} = await import("../src/metrics.js");

const account = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);

const TX_HASH = "0x" + "cd".repeat(32);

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

// ---- fake facilitator (for settlement outcome counters) --------------------

type FacilitatorBehavior = "ok" | "error";
let facilitatorBehavior: FacilitatorBehavior = "ok";
const facilitatorApp = new Hono();
facilitatorApp.post("/settle", (c) => {
  if (facilitatorBehavior === "error") {
    return c.json({ error: "facilitator exploded" }, 500);
  }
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
  resetMetrics();
  config.metricsEnabled = true;
  config.metricsToken = "";
  config.settleMode = "facilitator";
  facilitatorBehavior = "ok";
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

function postQuery(body: Record<string, unknown>, paymentHeader?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (paymentHeader) headers["PAYMENT-SIGNATURE"] = paymentHeader;
  return app.request("/v1/query", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function scrapeText(): Promise<string> {
  const res = await app.request("/metrics");
  expect(res.status).toBe(200);
  return res.text();
}

// ---- unit tests: registry primitives ---------------------------------------

describe("metrics registry primitives", () => {
  it("counters accumulate per label set and render Prometheus text", () => {
    const reg = new MetricsRegistry();
    const counter = reg.counter("demo_requests_total", "Demo counter.");
    counter.inc({ route: "/v1/query", status: 200 });
    counter.inc({ route: "/v1/query", status: 200 }, 2);
    counter.inc({ status: 402, route: "/v1/query" });

    // Label order does not matter for identity, but is sorted on render.
    expect(counter.get({ status: 200, route: "/v1/query" })).toBe(3);
    expect(counter.get({ route: "/v1/query", status: 402 })).toBe(1);
    expect(counter.get({ route: "/nope", status: 200 })).toBe(0);

    const text = reg.render();
    expect(text).toContain("# HELP demo_requests_total Demo counter.");
    expect(text).toContain("# TYPE demo_requests_total counter");
    expect(text).toContain(
      'demo_requests_total{route="/v1/query",status="200"} 3',
    );
    expect(text).toContain(
      'demo_requests_total{route="/v1/query",status="402"} 1',
    );
  });

  it("counter rejects negative / non-finite increments", () => {
    const counter = new Counter("demo_total", "Demo.");
    expect(() => counter.inc({}, -1)).toThrow(/>= 0/);
    expect(() => counter.inc({}, Number.NaN)).toThrow(/>= 0/);
    expect(() => counter.inc({}, Number.POSITIVE_INFINITY)).toThrow(/>= 0/);
  });

  it("escapes label values (backslash, quote, newline)", () => {
    expect(escapeLabelValue('a"b')).toBe('a\\"b');
    expect(escapeLabelValue("a\\b")).toBe("a\\\\b");
    expect(escapeLabelValue("a\nb")).toBe("a\\nb");

    const counter = new Counter("demo_escaped_total", "Escaped.");
    counter.inc({ reason: 'bad "quote"\nline' });
    expect(counter.render().join("\n")).toContain(
      'demo_escaped_total{reason="bad \\"quote\\"\\nline"} 1',
    );
  });

  it("histograms expose cumulative buckets, +Inf, sum and count", () => {
    const hist = new Histogram("demo_latency_seconds", "Latency.", [0.1, 0.5, 1]);
    hist.observe({ route: "/a" }, 0.05); // <= 0.1, 0.5, 1
    hist.observe({ route: "/a" }, 0.1); // exactly on boundary -> <= 0.1
    hist.observe({ route: "/a" }, 0.75); // <= 1 only
    hist.observe({ route: "/a" }, 2.5); // only +Inf

    const [series] = hist.snapshot();
    expect(series.count).toBe(4);
    expect(series.sum).toBeCloseTo(3.4, 10);
    expect(series.buckets).toEqual([
      { le: "0.1", count: 2 },
      { le: "0.5", count: 2 },
      { le: "1", count: 3 },
    ]);

    const text = hist.render().join("\n");
    expect(text).toContain("# TYPE demo_latency_seconds histogram");
    expect(text).toContain(
      'demo_latency_seconds_bucket{route="/a",le="0.1"} 2',
    );
    expect(text).toContain(
      'demo_latency_seconds_bucket{route="/a",le="0.5"} 2',
    );
    expect(text).toContain(
      'demo_latency_seconds_bucket{route="/a",le="1"} 3',
    );
    expect(text).toContain(
      'demo_latency_seconds_bucket{route="/a",le="+Inf"} 4',
    );
    expect(text).toContain('demo_latency_seconds_sum{route="/a"} 3.4');
    expect(text).toContain('demo_latency_seconds_count{route="/a"} 4');
  });

  it("histogram rejects negative observations and sorts bucket bounds", () => {
    const hist = new Histogram("demo_sorted_seconds", "Sorted.", [1, 0.1, 0.5]);
    expect(() => hist.observe({}, -0.1)).toThrow(/>= 0/);
    hist.observe({}, 0.2);
    const buckets = hist.snapshot()[0].buckets.map((b) => b.le);
    expect(buckets).toEqual(["0.1", "0.5", "1"]);
  });

  it("renders gauges and formats numbers compactly", () => {
    const text = renderGauges([
      { name: "demo_up", help: "Uptime.", samples: [{ value: 12 }] },
      {
        name: "demo_build_info",
        help: "Build.",
        samples: [{ labels: { version: "1.2.3", chain_id: "2368" }, value: 1 }],
      },
    ]);
    expect(text).toContain("# HELP demo_up Uptime.");
    expect(text).toContain("# TYPE demo_up gauge");
    expect(text).toContain("demo_up 12");
    expect(text).toContain(
      'demo_build_info{chain_id="2368",version="1.2.3"} 1',
    );
    expect(formatNumber(1)).toBe("1");
    expect(formatNumber(0.123456789)).toBe("0.123457");
  });

  it("snapshot returns counters and histograms keyed by metric name", () => {
    const reg = new MetricsRegistry();
    reg.counter("demo_c_total", "C.").inc({ a: "1" });
    reg.histogram("demo_h_seconds", "H.", [1]).observe({ a: "1" }, 0.5);
    const snap = reg.snapshot();
    expect(snap.counters["demo_c_total"]).toEqual([
      { labels: { a: "1" }, value: 1 },
    ]);
    expect(snap.histograms["demo_h_seconds"][0].count).toBe(1);
    expect(snap.histograms["demo_h_seconds"][0].buckets).toEqual([
      { le: "1", count: 1 },
    ]);
  });
});

// ---- unit tests: label normalisation ---------------------------------------

describe("label normalisation", () => {
  it("maps known routes and collapses unknown paths", () => {
    expect(normalizeRoute("/healthz")).toBe("/healthz");
    expect(normalizeRoute("/metrics")).toBe("/metrics");
    expect(normalizeRoute("/v1/pricing")).toBe("/v1/pricing");
    expect(normalizeRoute("/v1/settle")).toBe("/v1/settle");
    expect(normalizeRoute("/v1/query")).toBe("/v1/query");
    expect(normalizeRoute("/v1/query/")).toBe("/v1/query");
    expect(normalizeRoute("/v1/settle/0xabc123")).toBe("/v1/settle/:nonce");
    expect(normalizeRoute("/v1/anything-else")).toBe("/v1/other");
    expect(normalizeRoute("/v1/query/extra")).toBe("/v1/other");
    expect(normalizeRoute("/")).toBe("/other");
    expect(normalizeRoute("/robots.txt")).toBe("/other");
  });

  it("maps raw verification reasons to stable codes", () => {
    expect(
      normalizeRejectReason("amount below price (need 50000, got 10000)"),
    ).toBe("amount_below_price");
    expect(normalizeRejectReason("recipient mismatch")).toBe("recipient_mismatch");
    expect(normalizeRejectReason("authorization outside time window")).toBe(
      "outside_time_window",
    );
    expect(normalizeRejectReason("signature invalid")).toBe("invalid_signature");
    expect(
      normalizeRejectReason("signature verification failed: bad r"),
    ).toBe("invalid_signature");
    expect(normalizeRejectReason("invalid value")).toBe("invalid_value");
    expect(normalizeRejectReason("facilitator rejected payment")).toBe(
      "facilitator_rejected",
    );
    expect(normalizeRejectReason("facilitator verify 500")).toBe(
      "facilitator_error",
    );
    expect(normalizeRejectReason("facilitator unreachable: ECONNREFUSED")).toBe(
      "facilitator_unreachable",
    );
    expect(normalizeRejectReason("something brand new")).toBe("other");
    expect(normalizeRejectReason(undefined)).toBe("unknown");
  });

  it("maps settlement results to outcomes", () => {
    expect(normalizeSettlementOutcome({ ok: true })).toBe("settled");
    expect(normalizeSettlementOutcome({ ok: true, alreadySettled: true })).toBe(
      "already_settled",
    );
    expect(normalizeSettlementOutcome({ ok: false, status: 402 })).toBe(
      "rejected",
    );
    expect(normalizeSettlementOutcome({ ok: false, status: 502 })).toBe(
      "failed",
    );
  });

  it("parseBool accepts the usual truthy/falsy spellings and rejects junk", () => {
    expect(parseBool(undefined, true)).toBe(true);
    expect(parseBool("", false)).toBe(false);
    expect(parseBool("true", false)).toBe(true);
    expect(parseBool("1", false)).toBe(true);
    expect(parseBool("yes", false)).toBe(true);
    expect(parseBool("on", false)).toBe(true);
    expect(parseBool("false", true)).toBe(false);
    expect(parseBool("0", true)).toBe(false);
    expect(parseBool("no", true)).toBe(false);
    expect(parseBool("off", true)).toBe(false);
    expect(() => parseBool("maybe", true)).toThrow(/Invalid boolean/);
  });
});

// ---- HTTP: GET /metrics ----------------------------------------------------

describe("GET /metrics (Prometheus text format)", () => {
  it("serves HELP/TYPE headers, runtime gauges and build info", async () => {
    const res = await app.request("/metrics");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(res.headers.get("content-type")).toContain("version=0.0.4");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const text = await res.text();
    expect(text).toContain("# HELP x402_http_requests_total");
    expect(text).toContain("# TYPE x402_http_requests_total counter");
    expect(text).toContain("# TYPE x402_http_request_duration_seconds histogram");
    expect(text).toContain("# TYPE x402_payment_challenges_total counter");
    expect(text).toContain("# TYPE x402_payments_verified_total counter");
    expect(text).toContain("# TYPE x402_payments_rejected_total counter");
    expect(text).toContain("# TYPE x402_replays_rejected_total counter");
    expect(text).toContain("# TYPE x402_queries_served_total counter");
    expect(text).toContain("# TYPE x402_upstream_errors_total counter");
    expect(text).toContain("# TYPE x402_revenue_base_units_total counter");
    expect(text).toContain("# TYPE x402_settlements_total counter");
    expect(text).toContain("# TYPE x402_nonces_tracked gauge");
    expect(text).toContain("# TYPE x402_settlements_recorded gauge");
    expect(text).toContain("# TYPE x402_uptime_seconds gauge");
    expect(text).toContain("# TYPE x402_build_info gauge");

    expect(text).toContain("x402_nonces_tracked 0");
    expect(text).toContain("x402_settlements_recorded 0");
    expect(text).toMatch(/^x402_uptime_seconds \d+(\.\d+)?$/m);
    expect(text).toContain(
      `x402_build_info{asset="${config.asset}",chain_id="2368",nonce_store="memory",settle_mode="facilitator",verify_mode="local",version="${config.version}"} 1`,
    );
  });

  it("counts scrapes themselves (the /metrics request shows up on the next scrape)", async () => {
    await app.request("/metrics");
    const text = await scrapeText();
    expect(text).toContain(
      'x402_http_requests_total{method="GET",route="/metrics",status="200"} 1',
    );
  });

  it("counts 402 challenges by matched pricing tier", async () => {
    const res = await postQuery({ indicator: "hba1c" });
    expect(res.status).toBe(402);

    let text = await scrapeText();
    expect(text).toContain('x402_payment_challenges_total{tier="indicator"} 1');
    expect(text).toContain(
      'x402_http_requests_total{method="POST",route="/v1/query",status="402"} 1',
    );

    // GET /v1/query with no indicator -> default tier.
    const res2 = await app.request("/v1/query");
    expect(res2.status).toBe(402);
    text = await scrapeText();
    expect(text).toContain('x402_payment_challenges_total{tier="default"} 1');
    expect(text).toContain('x402_payment_challenges_total{tier="indicator"} 1');
  });

  it("counts verified payments, revenue and served queries by tier", async () => {
    // The hba1c indicator tier is $0.05 = 50000 base units.
    const payment = await signPayment({ value: "50000" });
    const res = await postQuery({ indicator: "hba1c" }, encodePayment(payment));
    expect(res.status).toBe(200);

    const text = await scrapeText();
    expect(text).toContain('x402_payments_verified_total{tier="indicator"} 1');
    expect(text).toContain(
      'x402_revenue_base_units_total{tier="indicator"} 50000',
    );
    expect(text).toContain('x402_queries_served_total{tier="indicator"} 1');
    expect(text).toContain(
      'x402_http_requests_total{method="POST",route="/v1/query",status="200"} 1',
    );
    // Latency histogram observed once for the route.
    expect(text).toContain('x402_http_request_duration_seconds_count{route="/v1/query"} 1');
    expect(text).toContain(
      'x402_http_request_duration_seconds_bucket{route="/v1/query",le="+Inf"} 1',
    );
  });

  it("counts rejected payments by normalised reason without leaking amounts", async () => {
    const payment = await signPayment({ value: "5000" });
    const res = await postQuery({}, encodePayment(payment));
    expect(res.status).toBe(402);

    const text = await scrapeText();
    expect(text).toContain(
      'x402_payments_rejected_total{reason="amount_below_price"} 1',
    );
    expect(text).not.toContain("got 5000");
    expect(paymentsRejected.get({ reason: "amount_below_price" })).toBe(1);
  });

  it("counts replay rejections", async () => {
    const payment = await signPayment();
    const header = encodePayment(payment);
    expect((await postQuery({}, header)).status).toBe(200);
    expect((await postQuery({}, header)).status).toBe(402);

    const text = await scrapeText();
    expect(text).toContain("x402_replays_rejected_total 1");
    expect(replaysRejected.get()).toBe(1);
    expect(text).toContain('x402_queries_served_total{tier="default"} 1');
  });

  it("counts malformed payment signatures per endpoint", async () => {
    const queryRes = await postQuery({}, "not-base64-json!!!");
    expect(queryRes.status).toBe(400);
    const settleRes = await app.request("/v1/settle", { method: "POST" });
    expect(settleRes.status).toBe(400);

    const text = await scrapeText();
    expect(text).toContain('x402_malformed_payments_total{endpoint="query"} 1');
    expect(text).toContain('x402_malformed_payments_total{endpoint="settle"} 1');
  });

  it("counts upstream failures", async () => {
    const original = config.upstreamUrl;
    config.upstreamUrl = "http://127.0.0.1:1"; // closed port -> ECONNREFUSED
    try {
      const payment = await signPayment();
      const res = await postQuery({}, encodePayment(payment));
      expect(res.status).toBe(502);
    } finally {
      config.upstreamUrl = original;
    }

    const text = await scrapeText();
    expect(text).toContain("x402_upstream_errors_total 1");
    expect(upstreamErrors.get()).toBe(1);
    // The payment was still accepted (and its nonce consumed) before the
    // upstream call failed, but it was not counted as a served query.
    expect(text).toContain('x402_payments_verified_total{tier="default"} 1');
    expect(text).not.toContain("x402_queries_served_total{tier=");
    expect(queriesServed.get({ tier: "default" })).toBe(0);
  });

  it("counts settlement outcomes (settled / already_settled / rejected / failed / disabled)", async () => {
    // settled
    const first = await signPayment();
    const header = encodePayment(first);
    const res1 = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": header },
    });
    expect(res1.status).toBe(200);
    // already_settled (idempotent retry)
    const res2 = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": header },
    });
    expect(res2.status).toBe(200);
    // rejected (underpaid)
    const cheap = await signPayment({ value: "5000" });
    const res3 = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": encodePayment(cheap) },
    });
    expect(res3.status).toBe(402);
    // failed (facilitator error)
    facilitatorBehavior = "error";
    const fourth = await signPayment();
    const res4 = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": encodePayment(fourth) },
    });
    expect(res4.status).toBe(502);
    // disabled
    facilitatorBehavior = "ok";
    config.settleMode = "disabled";
    const fifth = await signPayment();
    const res5 = await app.request("/v1/settle", {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": encodePayment(fifth) },
    });
    expect(res5.status).toBe(501);

    const text = await scrapeText();
    expect(text).toContain('x402_settlements_total{outcome="settled"} 1');
    expect(text).toContain(
      'x402_settlements_total{outcome="already_settled"} 1',
    );
    expect(text).toContain('x402_settlements_total{outcome="rejected"} 1');
    expect(text).toContain('x402_settlements_total{outcome="failed"} 1');
    expect(text).toContain('x402_settlements_total{outcome="disabled"} 1');
    expect(text).toContain(
      'x402_settlement_duration_seconds_count{outcome="settled"} 1',
    );
  });

  it("collapses unknown /v1 and non-/v1 paths into bounded route labels", async () => {
    const unknownV1 = await app.request("/v1/does-not-exist");
    expect(unknownV1.status).toBe(402);
    const notFound = await app.request("/nope");
    expect(notFound.status).toBe(404);

    const text = await scrapeText();
    expect(text).toContain(
      'x402_http_requests_total{method="GET",route="/v1/other",status="402"} 1',
    );
    expect(text).toContain(
      'x402_http_requests_total{method="GET",route="/other",status="404"} 1',
    );
    expect(text).not.toContain("/v1/does-not-exist");
  });
});

// ---- HTTP: JSON snapshot ---------------------------------------------------

describe("GET /metrics?format=json", () => {
  it("returns counters, histograms, gauges and build info as JSON", async () => {
    await postQuery({ indicator: "hba1c" }); // 402 challenge
    const payment = await signPayment({ value: "50000" });
    expect(
      (await postQuery({ indicator: "hba1c" }, encodePayment(payment))).status,
    ).toBe(200);

    const res = await app.request("/metrics?format=json");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    expect(body.ok).toBe(true);
    expect(body.service).toBe("jiuku-x402-gateway");
    expect(typeof body.timestamp).toBe("string");

    expect(body.counters["x402_payment_challenges_total"]).toEqual([
      { labels: { tier: "indicator" }, value: 1 },
    ]);
    expect(body.counters["x402_payments_verified_total"]).toEqual([
      { labels: { tier: "indicator" }, value: 1 },
    ]);
    expect(body.counters["x402_revenue_base_units_total"]).toEqual([
      { labels: { tier: "indicator" }, value: 50000 },
    ]);

    const hist = body.histograms["x402_http_request_duration_seconds"];
    expect(Array.isArray(hist)).toBe(true);
    expect(hist[0].count).toBeGreaterThanOrEqual(1);
    expect(hist[0].buckets.at(-1)).toEqual({
      le: "10",
      count: hist[0].count,
    });
    expect(hist[0].buckets.some((b: any) => b.le === "10")).toBe(true);

    expect(body.gauges.x402_nonces_tracked).toBeGreaterThanOrEqual(1);
    expect(typeof body.gauges.x402_settlements_recorded).toBe("number");
    expect(typeof body.gauges.x402_uptime_seconds).toBe("number");

    expect(body.build).toEqual({
      version: config.version,
      chain_id: "2368",
      verify_mode: "local",
      settle_mode: "facilitator",
      nonce_store: "memory",
      asset: config.asset,
    });
  });

  it("honours Accept: application/json as well", async () => {
    const res = await app.request("/metrics", {
      headers: { Accept: "application/json" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
  });
});

// ---- HTTP: access control / kill switch ------------------------------------

describe("GET /metrics access control", () => {
  it("requires the bearer token when METRICS_TOKEN is set", async () => {
    config.metricsToken = "s3cret-token";

    const noToken = await app.request("/metrics");
    expect(noToken.status).toBe(401);
    expect(noToken.headers.get("www-authenticate")).toContain("Bearer");

    const wrong = await app.request("/metrics", {
      headers: { Authorization: "Bearer nope" },
    });
    expect(wrong.status).toBe(401);

    const bearer = await app.request("/metrics", {
      headers: { Authorization: "Bearer s3cret-token" },
    });
    expect(bearer.status).toBe(200);

    const headerToken = await app.request("/metrics", {
      headers: { "X-Metrics-Token": "s3cret-token" },
    });
    expect(headerToken.status).toBe(200);
  });

  it("answers 404 when METRICS_ENABLED=false", async () => {
    config.metricsEnabled = false;
    const res = await app.request("/metrics");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("metrics disabled");

    config.metricsEnabled = true;
    const again = await app.request("/metrics");
    expect(again.status).toBe(200);
  });
});

// ---- sanity: registry exports are the ones app.ts increments ----------------

describe("registry wiring", () => {
  it("exposes the same counter objects the routes increment", () => {
    resetMetrics();
    httpRequests.inc({ route: "/v1/query", method: "POST", status: 402 });
    paymentChallenges.inc({ tier: "default" });
    paymentsVerified.inc({ tier: "default" });
    malformedPayments.inc({ endpoint: "query" });
    queriesServed.inc({ tier: "default" });
    revenueBaseUnits.inc({ tier: "default" }, 10000);
    settlements.inc({ outcome: "settled" });

    const snap = registry.snapshot();
    expect(snap.counters["x402_http_requests_total"]).toHaveLength(1);
    expect(snap.counters["x402_payment_challenges_total"]).toHaveLength(1);
    expect(snap.counters["x402_payments_verified_total"]).toHaveLength(1);
    expect(snap.counters["x402_malformed_payments_total"]).toHaveLength(1);
    expect(snap.counters["x402_queries_served_total"]).toHaveLength(1);
    expect(snap.counters["x402_revenue_base_units_total"]).toHaveLength(1);
    expect(snap.counters["x402_settlements_total"]).toHaveLength(1);
  });
});
