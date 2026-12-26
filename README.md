# Jiuku x402 Gateway

> **Pay-per-call x402 gateway in front of the Jiuku medical data query service — built for AI Agents on Kite Chain.**
>
> 九库查询 x402 计费调用窗口：给医疗数据查询服务加一层按次付费的 x402 网关，AI Agent 调用先收到 `402 Payment Required`，用 EIP-3009 签名支付后放行查询。

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

---

## What is this?

AI Agents increasingly need to buy data and API calls on their own. **x402** is the HTTP-native payment protocol that turns a plain `HTTP 402 Payment Required` response into a payable challenge: the agent signs a gasless **EIP-3009** transfer authorization (USDC-style stablecoin), retries the request with the signature, and the gateway verifies it before forwarding to the upstream data service.

This gateway puts that payment layer in front of a **medical data query service (Jiuku / 九库查询)**, so that:

- Every query is priced and billed per call (default `$0.01` / call)
- No API keys or accounts are needed — the payment itself is the credential
- The upstream data service stays private: the gateway proxies to it over a private network
- Payment receipts are returned with every response, giving agents a verifiable billing trail

## Architecture

```mermaid
sequenceDiagram
    participant A as AI Agent
    participant G as x402 Gateway
    participant K as Kite Chain
    participant J as Jiuku Query Service
    A->>G: 1. GET /v1/query
    G-->>A: 2. 402 + PAYMENT-REQUIRED (price, payTo, asset)
    A->>G: 3. retry + PAYMENT-SIGNATURE (EIP-3009)
    G->>K: 4. verify authorization (local / facilitator)
    G->>J: 5. forward query
    J-->>G: data
    G-->>A: 6. data + X-Payment-Receipt
```

- **Gateway** (this repo): Hono + viem, verifies EIP-3009 signatures, tracks nonces for replay protection, reverse-proxies to upstream.
- **Upstream** (`UPSTREAM_URL`): the real Jiuku service in production; a **synthetic mock backend** ships in this repo for demos.
- **Chain**: Kite Chain — testnet `2368` (`pieUSD`), mainnet `2366` (`USDC.e`).

## Quick start (local demo)

```bash
git clone <this-repo>
cd jiuku-x402-gateway
npm install

# terminal 1 - synthetic mock backend on :8090
npm run mock

# terminal 2 - gateway on :8080
cp .env.example .env   # set PAY_TO to your receiving wallet
npm run dev
```

First request — no payment, expect `402`:

```bash
curl -i "http://127.0.0.1:8080/v1/query"
```

```
HTTP/1.1 402 Payment Required
payment-required: eyJ4NDAyVmVyc2lvbiI6MSwiZXJyb3IiOiJwYXltZW50IHJlcXVpcmVkIiwi...

{
  "x402Version": 1,
  "error": "payment required",
  "accepts": [{
    "scheme": "exact",
    "network": "kite-testnet",
    "maxAmountRequired": "10000",
    "resource": "http://127.0.0.1:8080/v1/query",
    "payTo": "0xYourWallet...",
    "asset": "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
    "extra": { "name": "pieUSD", "version": "1" }
  }]
}
```

Paid request — sign an EIP-3009 `TransferWithAuthorization` over the challenge and retry with the `PAYMENT-SIGNATURE` header:

```bash
curl -i -X POST "http://127.0.0.1:8080/v1/query" \
  -H "Content-Type: application/json" \
  -H "PAYMENT-SIGNATURE: $(cat payment-signature.b64)" \
  -d '{"indicator":"hba1c","cohort":"t2dm-adult"}'
```

```
HTTP/1.1 200 OK
x-payment-receipt: {"payer":"0x...","amount":"10000","asset":"0x3812...","chainId":2368,...}

{ "ok": true, "simulated": true, "query": {...}, "result": {...} }
```

## Agent demo

A complete, runnable agent client lives in [`examples/agent-call.ts`](examples/agent-call.ts). It performs the whole flow automatically: sends the unpaid request, decodes the `402` challenge from `PAYMENT-REQUIRED`, signs an EIP-3009 `TransferWithAuthorization` with [viem](https://viem.sh), retries with `PAYMENT-SIGNATURE`, and prints the data plus the `x-payment-receipt`.

With the mock backend (`npm run mock`) and gateway (`npm run dev`) running:

```bash
npm run example
```

```
[agent] wallet: 0xC3C9...5194
[agent] 402: pay 10000 base units of pieUSD (0x38129c...) to 0x... on kite-testnet
[agent] paid retry -> HTTP 200
[agent] receipt: {"payer":"0xC3C9...","amount":"10000","asset":"0x38129c...","chainId":2368,...}
[agent] data: { "ok": true, "simulated": true, "result": { "value": 7.2, ... } }
```

Environment knobs: `GATEWAY_URL` (default `http://127.0.0.1:8080`), `AGENT_PRIVATE_KEY` (a `0x`-prefixed 32-byte key; if unset a throwaway key is generated — demo only), `QUERY_INDICATOR` / `QUERY_COHORT` (default `hba1c` / `t2dm-adult`).

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Gateway listen port |
| `CHAIN_ID` | `2368` | Kite chain id (2368 testnet / 2366 mainnet) |
| `KITE_RPC_URL` | `https://rpc-testnet.gokite.ai/` | Kite RPC endpoint |
| `PAY_TO` | — | Receiving wallet address (required) |
| `ASSET_ADDRESS` | `0x38129c...` (pieUSD) | EIP-3009 asset contract |
| `ASSET_NAME` / `ASSET_VERSION` | `pieUSD` / `1` | EIP-712 domain fields of the asset |
| `PRICE_USD` | `0.01` | Price per call in USD |
| `VERIFY_MODE` | `local` | `local` = verify with viem; `facilitator` = also call the Kite x402 facilitator |
| `FACILITATOR_URL` | `https://facilitator.pieverse.io/v2` | Facilitator endpoint |
| `UPSTREAM_URL` | `http://127.0.0.1:8090` | Jiuku query service address |
| `NONCE_TTL_SECONDS` | `600` | Replay-protection window |

## Production deployment (cloud gateway + private upstream)

The gateway is designed to sit on a small public server while the data service stays on a private machine:

```
Internet (Agents) -> [ Cloud server :8080 x402 gateway ]
                                |  Tailscale / WireGuard private network
                                v
                     [ Office machine :8090 Jiuku query service ]
```

- Gateway: `docker compose up -d` (or `npm run build && npm start`) with a `.env` that is **not** committed.
- Open port `8080` in the cloud firewall (or put a TLS reverse proxy on 443 in front).
- The upstream address is only reachable over the private network, so medical data never leaves the private perimeter.

## Security notes

- **No real patient data** in this repository — the bundled backend returns clearly-labelled synthetic values (`"simulated": true`).
- **No secrets committed** — `.env` is git-ignored; `PAY_TO` is a public receiving address, not a key.
- Replay protection: each authorization nonce is consumed once (in-memory store; use Redis/DB for multi-instance).
- The gateway verifies `amount >= price`, `to == PAY_TO`, the validity window, and the EIP-712 signature before forwarding.

## Tests

```bash
npm test
```

Covers: valid payment accepted, underpayment rejected, wrong recipient rejected, expired authorization rejected, tampered signature rejected, nonce replay rejected.

## Roadmap

- [ ] `POST /v1/settle` — optional on-chain settlement via the Kite facilitator
- [ ] Pricing tiers per endpoint / indicator
- [ ] Redis nonce store for multi-instance deployments
- [x] Agent demo client (`examples/agent-call.ts`)
- [ ] Metrics endpoint (`/metrics`)

## License

Apache-2.0
