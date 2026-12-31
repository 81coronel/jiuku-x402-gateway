import { describe, it, expect } from "vitest";

// Configure the gateway BEFORE importing it (config reads env at load time).
process.env.PAY_TO = "0x1111111111111111111111111111111111111111";
process.env.PRICE_USD = "0.01";
process.env.CHAIN_ID = "2368";
process.env.ASSET_ADDRESS = "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A";
process.env.ASSET_NAME = "pieUSD";
process.env.ASSET_VERSION = "1";
process.env.UPSTREAM_URL = "http://127.0.0.1:8090";

const { config, priceBaseUnits } = await import("../src/config.js");
const { networkName, buildPaymentRequired, paymentRequiredHeader } =
  await import("../src/payment/challenge.js");
const { DEFAULT_DESCRIPTION, usdToBaseUnits } = await import("../src/pricing.js");

const RESOURCE = "http://127.0.0.1:8080/v1/query";

function decodeHeader(header: string) {
  return JSON.parse(Buffer.from(header, "base64").toString("utf8"));
}

describe("networkName", () => {
  it("maps the Kite testnet chain id (2368)", () => {
    expect(networkName(2368)).toBe("kite-testnet");
  });

  it("maps the Kite mainnet chain id (2366)", () => {
    expect(networkName(2366)).toBe("kite-mainnet");
  });

  it("falls back to kite-chain-<id> for unknown chains", () => {
    expect(networkName(1)).toBe("kite-chain-1");
    expect(networkName(31337)).toBe("kite-chain-31337");
    expect(networkName(0)).toBe("kite-chain-0");
  });
});

describe("buildPaymentRequired", () => {
  it("quotes the default-tier price when no amount is given", () => {
    const payload = buildPaymentRequired(RESOURCE);
    expect(payload.x402Version).toBe(1);
    expect(payload.error).toBe("payment required");
    expect(payload.accepts).toHaveLength(1);
    expect(payload.accepts[0].maxAmountRequired).toBe(
      priceBaseUnits.toString(),
    );
    // $0.01 at 6 decimals = 10000 base units.
    expect(priceBaseUnits).toBe(10000n);
    expect(payload.accepts[0].maxAmountRequired).toBe("10000");
  });

  it("fills the full x402 `exact` option from config", () => {
    const [option] = buildPaymentRequired(RESOURCE).accepts;
    expect(option).toEqual({
      scheme: "exact",
      network: "kite-testnet",
      maxAmountRequired: "10000",
      resource: RESOURCE,
      description: DEFAULT_DESCRIPTION,
      mimeType: "application/json",
      payTo: config.payTo,
      asset: config.asset,
      maxTimeoutSeconds: 60,
      extra: {
        name: config.assetName,
        version: config.assetVersion,
      },
    });
  });

  it("uses the caller-supplied tier amount and description", () => {
    const payload = buildPaymentRequired(
      RESOURCE,
      50000n,
      `${DEFAULT_DESCRIPTION} (indicator "hba1c" tier)`,
    );
    expect(payload.accepts[0].maxAmountRequired).toBe("50000");
    expect(payload.accepts[0].description).toContain('indicator "hba1c" tier');
    expect(payload.accepts[0].resource).toBe(RESOURCE);
  });

  it("handles a uint256-sized amount without precision loss", () => {
    const max = 2n ** 256n - 1n;
    const payload = buildPaymentRequired(RESOURCE, max);
    expect(payload.accepts[0].maxAmountRequired).toBe(max.toString());
  });

  it("derives the quoted amount from the configured USD price", () => {
    const expected = usdToBaseUnits(
      config.pricing.defaultUsd,
      config.assetDecimals,
    );
    expect(buildPaymentRequired(RESOURCE).accepts[0].maxAmountRequired).toBe(
      expected.toString(),
    );
  });

  it("does not share mutable state between calls", () => {
    const first = buildPaymentRequired(RESOURCE, 10000n);
    first.accepts[0].maxAmountRequired = "999999";
    first.accepts.push(first.accepts[0]);
    const second = buildPaymentRequired(RESOURCE, 10000n);
    expect(second.accepts).toHaveLength(1);
    expect(second.accepts[0].maxAmountRequired).toBe("10000");
  });

  it("reflects a different resource URL per request", () => {
    const a = buildPaymentRequired("http://127.0.0.1:8080/v1/query?a=1");
    const b = buildPaymentRequired("http://127.0.0.1:8080/v1/query?indicator=hba1c");
    expect(a.accepts[0].resource).toBe("http://127.0.0.1:8080/v1/query?a=1");
    expect(b.accepts[0].resource).toContain("indicator=hba1c");
  });
});

describe("paymentRequiredHeader", () => {
  it("round-trips the payload through base64 JSON", () => {
    const payload = buildPaymentRequired(RESOURCE, 30000n, "custom quote");
    const header = paymentRequiredHeader(payload);
    expect(typeof header).toBe("string");
    expect(header).not.toContain("\n");
    expect(decodeHeader(header)).toEqual(payload);
  });

  it("emits standard base64 (decodable by base64url decoders too)", () => {
    const header = paymentRequiredHeader(buildPaymentRequired(RESOURCE));
    expect(header).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const base64url = header.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(JSON.parse(Buffer.from(base64url, "base64url").toString("utf8"))).toEqual(
      buildPaymentRequired(RESOURCE),
    );
  });

  it("round-trips non-ASCII and JSON-special characters in the description", () => {
    const description = '九库查询 "hba1c" tier \\ 支付报价 — $0.05';
    const payload = buildPaymentRequired(RESOURCE, 50000n, description);
    const decoded = decodeHeader(paymentRequiredHeader(payload));
    expect(decoded.accepts[0].description).toBe(description);
    expect(decoded).toEqual(payload);
  });

  it("is deterministic for the same payload and differs across amounts", () => {
    const a = paymentRequiredHeader(buildPaymentRequired(RESOURCE, 10000n));
    const b = paymentRequiredHeader(buildPaymentRequired(RESOURCE, 10000n));
    const c = paymentRequiredHeader(buildPaymentRequired(RESOURCE, 20000n));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
