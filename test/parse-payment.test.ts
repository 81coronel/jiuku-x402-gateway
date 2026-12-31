import { describe, it, expect } from "vitest";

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
process.env.FACILITATOR_URL = "http://127.0.0.1:1";

const { parsePaymentSignature } = await import("../src/payment/verify.js");
const { app } = await import("../src/app.js");

const VALID_AUTH = {
  from: "0x1111111111111111111111111111111111111111",
  to: "0x1111111111111111111111111111111111111111",
  value: "10000",
  validAfter: "0",
  validBefore: "1730000000",
  nonce: "0x" + "ab".repeat(32),
};

const VALID_PAYMENT = {
  signature: "0x" + "cd".repeat(65),
  authorization: VALID_AUTH,
};

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64");
}

describe("parsePaymentSignature", () => {
  it("decodes a well-formed payment signature", () => {
    const parsed = parsePaymentSignature(encode(VALID_PAYMENT));
    expect(parsed).not.toBeNull();
    expect(parsed).toEqual(VALID_PAYMENT);
  });

  it("accepts base64url-encoded headers (no padding, - and _)", () => {
    const raw = Buffer.from(JSON.stringify(VALID_PAYMENT)).toString("base64");
    const base64url = raw
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(parsePaymentSignature(base64url)).toEqual(VALID_PAYMENT);
  });

  it("tolerates surrounding whitespace", () => {
    const header = `  ${encode(VALID_PAYMENT)}\n`;
    expect(parsePaymentSignature(header)).toEqual(VALID_PAYMENT);
  });

  it("preserves unknown extra fields (forward compatible)", () => {
    const payment = {
      ...VALID_PAYMENT,
      x402Version: 1,
      authorization: { ...VALID_AUTH, extraField: "kept" },
    };
    const parsed = parsePaymentSignature(encode(payment));
    expect(parsed).not.toBeNull();
    expect((parsed as any).x402Version).toBe(1);
    expect((parsed as any).authorization.extraField).toBe("kept");
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", "   \n\t "],
    ["plain garbage", "not-base64-json!!!"],
    ["base64 of non-JSON text", Buffer.from("hello world").toString("base64")],
    ["base64 of JSON null", encode(null)],
    ["base64 of a JSON array", encode([VALID_PAYMENT])],
    ["base64 of an empty object", encode({})],
    ["base64 of a JSON string", encode("payment")],
  ])("rejects %s", (_label, header) => {
    expect(parsePaymentSignature(header)).toBeNull();
  });

  it.each([
    ["missing signature", { authorization: VALID_AUTH }],
    ["non-string signature", { signature: 123, authorization: VALID_AUTH }],
    ["empty signature", { signature: "", authorization: VALID_AUTH }],
    ["blank signature", { signature: "   ", authorization: VALID_AUTH }],
    ["null signature", { signature: null, authorization: VALID_AUTH }],
    ["missing authorization", { signature: VALID_PAYMENT.signature }],
    ["null authorization", { signature: VALID_PAYMENT.signature, authorization: null }],
    ["string authorization", { signature: VALID_PAYMENT.signature, authorization: "x" }],
    ["array authorization", { signature: VALID_PAYMENT.signature, authorization: [] }],
    [
      "authorization missing from",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, from: undefined } },
    ],
    [
      "authorization missing to",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, to: undefined } },
    ],
    [
      "authorization missing value",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, value: undefined } },
    ],
    [
      "authorization missing validAfter",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, validAfter: undefined } },
    ],
    [
      "authorization missing validBefore",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, validBefore: undefined } },
    ],
    [
      "authorization missing nonce",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, nonce: undefined } },
    ],
    [
      "numeric authorization value",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, value: 10000 } },
    ],
    [
      "empty authorization nonce",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, nonce: "" } },
    ],
    [
      "blank authorization from",
      { signature: VALID_PAYMENT.signature, authorization: { ...VALID_AUTH, from: "  " } },
    ],
  ])("rejects %s", (_label, payment) => {
    expect(parsePaymentSignature(encode(payment))).toBeNull();
  });
});

describe("PAYMENT-SIGNATURE handling over HTTP", () => {
  it("answers 400 for a structurally invalid authorization on /v1/query", async () => {
    const header = encode({
      signature: VALID_PAYMENT.signature,
      authorization: { ...VALID_AUTH, nonce: undefined },
    });
    const res = await app.request("/v1/query", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "payment-signature": header,
      },
      body: JSON.stringify({ indicator: "hba1c" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("malformed PAYMENT-SIGNATURE");
  });

  it("answers 400 for garbage on /v1/query", async () => {
    const res = await app.request("/v1/query", {
      headers: { "payment-signature": "definitely-not-base64-json" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("malformed PAYMENT-SIGNATURE");
  });

  it("answers 400 for a malformed payment on /v1/settle", async () => {
    const res = await app.request("/v1/settle", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "payment-signature": encode({ signature: "0xabc", authorization: [] }),
      },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("malformed PAYMENT-SIGNATURE");
  });

  it("lets a well-formed but unverifiable payment reach verification (402, not 400)", async () => {
    const res = await app.request("/v1/query", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "payment-signature": encode(VALID_PAYMENT),
      },
      body: JSON.stringify({ indicator: "hba1c" }),
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.error).toBe("payment verification failed");
    expect(body.reason).toBeTruthy();
  });
});
