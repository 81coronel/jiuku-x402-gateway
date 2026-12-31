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
process.env.VERIFY_MODE = "local";

const { verifyPayment } = await import("../src/payment/verify.js");

const account = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const RESOURCE = "http://127.0.0.1:8080/v1/query";

async function signAuthorization(
  overrides: Partial<{
    from: string;
    to: string;
    value: string;
    validAfter: string;
    validBefore: string;
    nonce: string;
  }> = {},
) {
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

describe("verifyPayment edge cases", () => {
  it("accepts an overpayment and reports the signed amount", async () => {
    const payment = await signAuthorization({ value: "25000" });
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(true);
    expect(result.amount).toBe(25000n);
  });

  it("compares against a caller-supplied tier price", async () => {
    const payment = await signAuthorization({ value: "20000" });
    const result = await verifyPayment(payment, RESOURCE, 50000n);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("need 50000");
    expect(result.reason).toContain("got 20000");
  });

  it("rejects a non-numeric value field", async () => {
    const payment = await signAuthorization();
    payment.authorization.value = "not-a-number";
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("invalid value");
  });

  it("rejects an authorization that is not valid yet", async () => {
    const payment = await signAuthorization({
      validAfter: String(Math.floor(Date.now() / 1000) + 300),
      validBefore: String(Math.floor(Date.now() / 1000) + 600),
    });
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("time window");
  });

  it("rejects a malformed signature without throwing", async () => {
    const payment = await signAuthorization();
    payment.signature = "0x1234";
    const result = await verifyPayment(payment, RESOURCE);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("signature");
  });
});
