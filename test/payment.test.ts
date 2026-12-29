import { describe, it, expect } from "vitest";
import { privateKeyToAccount } from "viem/accounts";

// Configure the gateway BEFORE importing it (config reads env at load time).
process.env.PAY_TO = "0x1111111111111111111111111111111111111111";
process.env.PRICE_USD = "0.01";
process.env.CHAIN_ID = "2368";
process.env.ASSET_ADDRESS = "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A";
process.env.ASSET_NAME = "pieUSD";
process.env.ASSET_VERSION = "1";
process.env.UPSTREAM_URL = "http://127.0.0.1:8090";

const { verifyPayment } = await import("../src/payment/verify.js");
const { consumeNonce } = await import("../src/payment/nonce.js");

const account = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const RESOURCE = "http://127.0.0.1:8080/v1/query";

async function signAuthorization(overrides: Partial<{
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

describe("verifyPayment", () => {
  it("accepts a valid EIP-3009 payment", async () => {
    const payment = await signAuthorization();
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(true);
    expect(result.payer?.toLowerCase()).toBe(account.address.toLowerCase());
    expect(result.amount).toBe(10000n);
  });

  it("rejects an amount below the price", async () => {
    const payment = await signAuthorization({ value: "5000" });
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("below price");
  });

  it("rejects a wrong recipient", async () => {
    const payment = await signAuthorization({
      to: "0x2222222222222222222222222222222222222222",
    });
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("recipient");
  });

  it("rejects an expired authorization", async () => {
    const payment = await signAuthorization({
      validAfter: "0",
      validBefore: String(Math.floor(Date.now() / 1000) - 10),
    });
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("time window");
  });

  it("rejects a tampered signature", async () => {
    const payment = await signAuthorization();
    payment.signature =
      "0x" + "ff".repeat(32) + "00".repeat(32) + "1b";
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(false);
  });
});

describe("consumeNonce", () => {
  it("allows a nonce once and rejects replays", async () => {
    const nonce = "0x" + "ab".repeat(32);
    expect(await consumeNonce(nonce)).toBe(true);
    expect(await consumeNonce(nonce)).toBe(false);
  });

  it("treats nonces case-insensitively", async () => {
    const nonce = "0x" + "CD".repeat(32);
    expect(await consumeNonce(nonce)).toBe(true);
    expect(await consumeNonce(nonce.toLowerCase())).toBe(false);
  });
});
