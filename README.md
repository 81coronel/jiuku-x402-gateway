# Jiuku x402 Gateway

> **Pay-per-call x402 gateway in front of the Jiuku medical data query service — built for AI Agents on Kite Chain.**
>
> 九库查询 x402 计费调用窗口：给医疗数据查询服务加一层按次付费的 x402 网关，AI Agent 调用先收到 `402 Payment Required`，用 EIP-3009 签名支付后放行查询。

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

---

## What is this?

AI Agents increasingly need to buy data and API calls on their own. **x402** is the HTTP-native payment protocol that turns a plain `HTTP 402 Payment Required` response into a payable challenge: the agent signs a gasless **EIP-3009** transfer authorization (USDC-style stablecoin), retries the request with the signature, and the gateway verifies it before forwarding to the upstream data service.

This gateway puts that payment layer in front of a **medical data query service (Jiuku / 九库查询)**, so that:

- Every query is priced and billed per call — flat `$0.01` by default, or **tiered per endpoint / indicator** via `PRICING_TIERS`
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

## Settlement (`POST /v1/settle`)

Paying for a query verifies the EIP-3009 authorization and returns a receipt, but it does **not** broadcast the transfer. Settlement is an explicit, optional step so the gateway can run in verify-only mode (default) or hand the signed authorization to the Kite facilitator for on-chain settlement.

Enable it with `SETTLE_MODE=facilitator` (default is `disabled`, in which case the endpoint answers `501` and never calls out):

```bash
# same PAYMENT-SIGNATURE used for the query — or {"paymentSignature":"<base64>"} in the JSON body
curl -i -X POST "http://127.0.0.1:8080/v1/settle" \
  -H "PAYMENT-SIGNATURE: $(cat payment-signature.b64)"
```

```
HTTP/1.1 200 OK
x-settlement-receipt: {"nonce":"0x...","payer":"0x...","amount":"10000","asset":"0x3812...","chainId":2368,"network":"kite-testnet","txHash":"0x...","settledAt":"...","alreadySettled":false}

{
  "ok": true,
  "nonce": "0x...",
  "payer": "0x...",
  "amount": "10000",
  "asset": "0x3812...",
  "chainId": 2368,
  "network": "kite-testnet",
  "txHash": "0x...",
  "settledAt": "2026-12-27T...",
  "alreadySettled": false
}
```

Behaviour:

- The authorization is re-verified locally before the facilitator is contacted (`amount >= price`, `to == PAY_TO`, time window, signature). The required price is the tier quote recorded when the nonce was consumed at query time (e.g. an `hba1c` query paid at `$0.05` settles against `50000` base units, not the cheaper default); if the nonce was never seen, the `/v1/query` quote applies — pass `"indicator"` in the JSON body (or `?indicator=`) to select the indicator tier explicitly.
- The gateway calls `POST {FACILITATOR_URL}/settle` with the standard x402 `{ x402Version, scheme, network, resource, payment }` payload and reads `txHash` (or `transaction`) from the response.
- **Idempotent**: once a nonce is settled, repeated calls return the recorded receipt with `alreadySettled: true` and never broadcast twice. Concurrent calls for the same nonce are deduplicated.
- A facilitator rejection or HTTP error answers `502` with an `x-settlement-error` header and does **not** mark the nonce settled, so a retry is allowed.
- The query receipt (`x-payment-receipt`) includes the authorization `nonce`, so an agent can settle after the fact.
- `GET /v1/settle/:nonce` looks up the recorded settlement (`txHash`, `settledAt`) for a nonce, or `404` if it was not settled by this gateway.

## Pricing tiers (per endpoint / indicator)

Not every query costs the same: a lab indicator like `hba1c` can be priced differently from a cheap one, and an endpoint can carry its own base price. Configure it with one env var, `PRICING_TIERS`, using a compact `key=usd` DSL (no JSON quoting needed in `.env` or docker-compose):

```bash
PRICING_TIERS="default=0.01,indicator:hba1c=0.05,indicator:ldl_c=0.03,endpoint:/v1/query=0.02"
```

| Key | Matches | Example |
|---|---|---|
| `default=<usd>` | fallback price (overrides `PRICE_USD`) | `default=0.01` |
| `indicator:<name>=<usd>` | the request `indicator` — JSON body field first, then `?indicator=` (case-insensitive) | `indicator:hba1c=0.05` |
| `endpoint:<path>=<usd>` | the request path | `endpoint:/v1/query=0.02` |

**Precedence** (most specific first): `indicator` → `endpoint` → `default`. With the example above:

| Request | Matched tier | Price (base units, 6 decimals) |
|---|---|---|
| `POST /v1/query {"indicator":"hba1c"}` | indicator | `50000` (`$0.05`) |
| `POST /v1/query {"indicator":"ldl_c"}` | indicator | `30000` (`$0.03`) |
| `POST /v1/query {"indicator":"bmi"}` | endpoint | `20000` (`$0.02`) |
| `GET /v1/other` | default | `10000` (`$0.01`) |

Behaviour:

- The `402` challenge (`maxAmountRequired` and the `payment-required` header) always quotes the tier price for **that** request, and its `description` names the matched tier.
- Verification checks `amount >= tier price`; paying the default price for an `hba1c` query is rejected with `402` and `x-payment-error: amount below price (need 50000, got 10000)`.
- The receipt (`x-payment-receipt`) records `price`, `priceUsd`, `tier` and `indicator`, and the consumed nonce remembers the quote so `POST /v1/settle` re-verifies against the same tier price.
- `GET /v1/pricing` is a free discovery endpoint: it returns the full tier table (`default` / `endpoints` / `indicators`) in USD and base units, plus the precedence order, so an agent can look up the price before sending a request.
- Invalid `PRICING_TIERS` entries (unknown prefix, non-positive or non-numeric price) throw at startup so the gateway never silently charges the wrong amount.
- Leave `PRICING_TIERS` unset to keep the previous flat `PRICE_USD` behaviour (single default tier).

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Gateway listen port |
| `CHAIN_ID` | `2368` | Kite chain id (2368 testnet / 2366 mainnet) |
| `KITE_RPC_URL` | `https://rpc-testnet.gokite.ai/` | Kite RPC endpoint |
| `PAY_TO` | — | Receiving wallet address (required) |
| `ASSET_ADDRESS` | `0x38129c...` (pieUSD) | EIP-3009 asset contract |
| `ASSET_NAME` / `ASSET_VERSION` | `pieUSD` / `1` | EIP-712 domain fields of the asset |
| `PRICE_USD` | `0.01` | Default price per call in USD (overridden by `default=` in `PRICING_TIERS`) |
| `PRICING_TIERS` | unset | Optional tier table, e.g. `default=0.01,indicator:hba1c=0.05,endpoint:/v1/query=0.02` (precedence: indicator > endpoint > default) |
| `VERIFY_MODE` | `local` | `local` = verify with viem; `facilitator` = also call the Kite x402 facilitator |
| `FACILITATOR_URL` | `https://facilitator.pieverse.io/v2` | Facilitator endpoint (`/verify` and `/settle`) |
| `SETTLE_MODE` | `disabled` | `disabled` = `POST /v1/settle` answers `501`; `facilitator` = settle on-chain via the facilitator |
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

Covers: valid payment accepted, underpayment rejected, wrong recipient rejected, expired authorization rejected, tampered signature rejected, nonce replay rejected, settlement (`POST /v1/settle`): facilitator settle call shape, idempotent retries, body/header signature input, facilitator rejection/error handling, disabled mode, nonce lookup, and query-then-settle end-to-end; tiered pricing (`test/pricing.test.ts`): `PRICING_TIERS` parsing and validation, precedence (indicator > endpoint > default), indicator extraction from body vs query string, per-tier `402` quotes, per-tier verification/receipts, `GET /v1/pricing`, nonce price metadata, and settlement re-verification against the recorded tier price.

## Roadmap

- [x] `POST /v1/settle` — optional on-chain settlement via the Kite facilitator
- [x] Pricing tiers per endpoint / indicator
- [ ] Redis nonce store for multi-instance deployments
- [x] Agent demo client (`examples/agent-call.ts`)
- [ ] Metrics endpoint (`/metrics`)

## License

Apache-2.0
