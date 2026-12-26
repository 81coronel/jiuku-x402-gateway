/**
 * examples/agent-call.ts
 * ----------------------
 * End-to-end demo of an AI agent buying a Jiuku query through the x402
 * gateway: 402 challenge -> EIP-3009 TransferWithAuthorization -> retry
 * with PAYMENT-SIGNATURE -> data + x-payment-receipt.
 *
 * Run the full local flow in three terminals:
 *   npm run mock      # synthetic Jiuku backend on :8090
 *   npm run dev       # gateway on :8080
 *   npm run example   # this script
 *
 * Optional env:
 *   GATEWAY_URL        default http://127.0.0.1:8080
 *   AGENT_PRIVATE_KEY  0x-prefixed 32-byte key; omitted -> throwaway key (demo only)
 *   QUERY_INDICATOR    default hba1c
 *   QUERY_COHORT       default t2dm-adult
 */
import { randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";

const GATEWAY_URL = (process.env.GATEWAY_URL ?? "http://127.0.0.1:8080").replace(
  /\/$/,
  "",
);
const QUERY_PATH = "/v1/query";

interface PaymentOption {
  scheme: string;
  network: string;
  maxAmountRequired: string;
  resource: string;
  description?: string;
  mimeType?: string;
  payTo: `0x${string}`;
  asset: `0x${string}`;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
}

interface PaymentRequired {
  x402Version: number;
  error: string;
  accepts: PaymentOption[];
}

interface PaymentSignaturePayload {
  signature: `0x${string}`;
  authorization: {
    from: `0x${string}`;
    to: `0x${string}`;
    value: string;
    validAfter: string;
    validBefore: string;
    nonce: `0x${string}`;
  };
}

/** x402 network names -> EIP-155 chain ids used for the EIP-712 domain. */
const NETWORK_TO_CHAIN_ID: Record<string, number> = {
  "kite-testnet": 2368,
  "kite-mainnet": 2366,
};

function chainIdFor(network: string): number {
  const id = NETWORK_TO_CHAIN_ID[network];
  if (!id) throw new Error(`Unsupported x402 network: ${network}`);
  return id;
}

function decodeChallenge(header: string): PaymentRequired | null {
  try {
    return JSON.parse(
      Buffer.from(header, "base64").toString("utf8"),
    ) as PaymentRequired;
  } catch {
    return null;
  }
}

function loadAccount() {
  const key = process.env.AGENT_PRIVATE_KEY;
  if (key) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
      throw new Error(
        "AGENT_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string",
      );
    }
    return privateKeyToAccount(key as `0x${string}`);
  }
  console.warn(
    "[agent] AGENT_PRIVATE_KEY not set - using a throwaway key (demo only)",
  );
  return privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`);
}

/** Sign an EIP-3009 TransferWithAuthorization for the quoted payment option. */
async function signPayment(
  account: ReturnType<typeof loadAccount>,
  option: PaymentOption,
): Promise<string> {
  const chainId = chainIdFor(option.network);
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: account.address,
    to: option.payTo,
    value: option.maxAmountRequired,
    validAfter: String(now - 60),
    validBefore: String(now + Math.min(option.maxTimeoutSeconds || 60, 300)),
    nonce: `0x${randomBytes(32).toString("hex")}` as `0x${string}`,
  };

  const signature = await account.signTypedData({
    domain: {
      name: option.extra.name,
      version: option.extra.version,
      chainId,
      verifyingContract: option.asset,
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
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  });

  const payload: PaymentSignaturePayload = { signature, authorization };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

async function main(): Promise<void> {
  const account = loadAccount();
  const url = `${GATEWAY_URL}${QUERY_PATH}`;
  const body = JSON.stringify({
    indicator: process.env.QUERY_INDICATOR ?? "hba1c",
    cohort: process.env.QUERY_COHORT ?? "t2dm-adult",
  });

  console.log(`[agent] wallet: ${account.address}`);
  console.log(`[agent] POST ${url}`);

  // 1. Unpaid request -> expect 402 + PAYMENT-REQUIRED.
  const first = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  if (first.status !== 402) {
    console.log(
      `[agent] gateway answered HTTP ${first.status} without asking for payment`,
    );
    console.log(await first.text());
    return;
  }

  const headerChallenge = first.headers.get("payment-required");
  const challenge =
    (headerChallenge ? decodeChallenge(headerChallenge) : null) ??
    ((await first.json()) as PaymentRequired);
  const option = challenge.accepts?.[0];
  if (!option) throw new Error("402 response has no payment options");
  if (option.scheme !== "exact") {
    throw new Error(`unsupported payment scheme: ${option.scheme}`);
  }

  console.log(
    `[agent] 402: pay ${option.maxAmountRequired} base units of ` +
      `${option.extra.name} (${option.asset}) to ${option.payTo} on ${option.network}`,
  );

  // 2. Sign EIP-3009 authorization and retry with PAYMENT-SIGNATURE.
  const paymentSignature = await signPayment(account, option);
  const paid = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "PAYMENT-SIGNATURE": paymentSignature,
    },
    body,
  });

  console.log(`[agent] paid retry -> HTTP ${paid.status}`);
  const receipt = paid.headers.get("x-payment-receipt");
  if (receipt) console.log(`[agent] receipt: ${receipt}`);

  const text = await paid.text();
  if (!paid.ok) {
    const reason = paid.headers.get("x-payment-error");
    console.error(
      `[agent] payment rejected${reason ? ` (${reason})` : ""}: ${text}`,
    );
    process.exitCode = 1;
    return;
  }

  console.log("[agent] data:");
  try {
    console.log(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    console.log(text);
  }
}

main().catch((error) => {
  console.error("[agent] fatal:", error);
  process.exitCode = 1;
});
