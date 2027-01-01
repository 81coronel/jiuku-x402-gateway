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
- Operational metrics at `GET /metrics` — Prometheus text format with request, challenge, verification, replay, upstream and settlement counters plus runtime gauges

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

- **Gateway** (this repo): Hono + viem, verifies EIP-3009 signatures, tracks nonces for replay protection (pluggable memory / file / Redis store), reverse-proxies to upstream.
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

## Nonce persistence (memory / file / Redis)

Replay protection relies on remembering every authorization nonce that has been spent. The store behind that check is pluggable via `NONCE_STORE`:

| `NONCE_STORE` | Backing store | Survives restart | Multi-instance | Use when |
|---|---|---|---|---|
| `memory` (default) | process-local `Map` | ✗ | ✗ | local dev, single process |
| `file` | JSON file at `NONCE_FILE`, atomic rewrite (temp + rename) | ✓ | ✗ (single writer) | one gateway host / docker container with a volume |
| `redis` | Redis keys `SET ... NX PX <ttl>` | ✓ | ✓ | several gateway replicas behind a load balancer |

```bash
# single host, keep nonces across restarts
NONCE_STORE=file
NONCE_FILE=.data/nonces.json      # git-ignored, relative to the working dir

# multi-instance, shared replay-protection view
NONCE_STORE=redis
REDIS_URL=redis://:password@redis.internal:6379/0   # rediss:// for TLS
NONCE_KEY_PREFIX=jiuku:x402:nonce:
```

Behaviour:

- The interface (`consume(key, ttlMs, meta)` / `getMeta(key)` / `count()`) is async in every backend, so the route (`app.ts`) and settlement (`settle.ts`) await the nonce check. `consumeNonce` / `getNonceMeta` / `nonceCount` in `src/payment/nonce.ts` are the facade over the active store.
- **File store**: the whole store is one JSON document (`{ "version": 1, "nonces": { "<nonce>": { "expiresAt", "meta" } } }`), written atomically via a temp file + rename. Mutations inside one process are serialised through a promise chain; expired entries are pruned on the next mutation. A missing file is an empty store; a **corrupt or unexpected file throws** instead of being treated as empty — replay protection fails closed rather than silently resetting. Several gateway processes must not share one file (last writer wins would drop entries) — use Redis for that.
- **Redis store**: zero extra dependencies — a small built-in RESP2 client over `node:net`/`node:tls`. `consume` is a single atomic `SET <prefix><nonce> <json> NX PX <ttlMs>` (returns `OK` or nil), so concurrent requests on different replicas can never both win. `getMeta` is `GET`, `count` is a `SCAN` loop over `<prefix>*`. TTL is enforced by Redis itself. `REDIS_URL` supports `redis://host:port`, `redis://:password@host:port/db`, `redis://user:password@host:port/db` and `rediss://` (TLS); the client reconnects transparently if the connection drops.
- The per-nonce price quote (`priceBaseUnits`, `tier`, `endpoint`, `indicator`) is persisted alongside the nonce in all three stores, so settlement re-verifies against the recorded tier price even after a restart or on another replica.
- `GET /healthz` reports the active backend (`nonceStore`) and the number of live entries (`noncesTracked`).
- The docker-compose file defaults to the file store on a named volume (`gateway-data`); `docker compose` users get restart-safe replay protection without extra services.
- Unknown `NONCE_STORE` values throw at startup so a typo never silently falls back to the in-memory store.

> Scope note: settlement records (`GET /v1/settle/:nonce`) are still kept in memory per instance; only nonce replay protection is pluggable today.

## Metrics (`GET /metrics`)

Operators get a Prometheus-compatible scrape endpoint. It is **free and unauthenticated by default** (protect it with `METRICS_TOKEN` or keep it on the private interface when the gateway is public):

```bash
curl -s "http://127.0.0.1:8080/metrics"                 # Prometheus text format (0.0.4)
curl -s "http://127.0.0.1:8080/metrics?format=json"     # JSON snapshot (or Accept: application/json)
curl -s -H "Authorization: Bearer $METRICS_TOKEN" "http://127.0.0.1:8080/metrics"
```

```
# HELP x402_http_requests_total Total HTTP requests handled, by normalised route, method and status code.
# TYPE x402_http_requests_total counter
x402_http_requests_total{method="POST",route="/v1/query",status="402"} 4
x402_http_requests_total{method="POST",route="/v1/query",status="200"} 2
# TYPE x402_payment_challenges_total counter
x402_payment_challenges_total{tier="indicator"} 3
x402_payment_challenges_total{tier="default"} 1
# TYPE x402_payments_verified_total counter
x402_payments_verified_total{tier="indicator"} 2
# TYPE x402_queries_served_total counter
x402_queries_served_total{tier="indicator"} 2
# TYPE x402_revenue_base_units_total counter
x402_revenue_base_units_total{tier="indicator"} 100000
# TYPE x402_nonces_tracked gauge
x402_nonces_tracked 2
# TYPE x402_build_info gauge
x402_build_info{asset="0x3812...",chain_id="2368",nonce_store="memory",settle_mode="disabled",verify_mode="local",version="0.1.0"} 1
```

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `x402_http_requests_total` | counter | `route`, `method`, `status` | Every HTTP request handled by the gateway |
| `x402_http_request_duration_seconds` | histogram | `route` | Request latency (buckets `0.005 … 10`s) |
| `x402_payment_challenges_total` | counter | `tier` | `402` challenges issued (unpaid requests), by matched pricing tier |
| `x402_payments_verified_total` | counter | `tier` | Payments accepted after EIP-3009 verification |
| `x402_payments_rejected_total` | counter | `reason` | Verification failures, by normalised code (`amount_below_price`, `recipient_mismatch`, `outside_time_window`, `invalid_signature`, `invalid_value`, `facilitator_rejected`, `facilitator_error`, `facilitator_unreachable`, `other`) |
| `x402_replays_rejected_total` | counter | — | Paid retries rejected because the nonce was already spent |
| `x402_malformed_payments_total` | counter | `endpoint` (`query`/`settle`) | Missing or unparseable `PAYMENT-SIGNATURE` |
| `x402_queries_served_total` | counter | `tier` | Paid queries successfully forwarded to the upstream query service |
| `x402_upstream_errors_total` | counter | — | Paid queries that failed because upstream was unavailable (`502`) |
| `x402_revenue_base_units_total` | counter | `tier` | Verified payment amounts in asset base units (sum of `amount`, 6-decimal USDC-style units) |
| `x402_settlements_total` | counter | `outcome` (`settled`/`already_settled`/`rejected`/`failed`/`disabled`) | `POST /v1/settle` attempts |
| `x402_settlement_duration_seconds` | histogram | `outcome` | Time spent in settlement (local re-verify + facilitator call) |
| `x402_nonces_tracked` | gauge | — | Live entries in the active nonce store (`memory`/`file`/`redis`) |
| `x402_settlements_recorded` | gauge | — | Settlement records kept in memory by this instance |
| `x402_uptime_seconds` | gauge | — | Seconds since the process started |
| `x402_build_info` | gauge | `version`, `chain_id`, `verify_mode`, `settle_mode`, `nonce_store`, `asset` | Always `1`; config fingerprint for dashboards |

Behaviour:

- **Bounded cardinality**: `route` is normalised (`/healthz`, `/metrics`, `/v1/pricing`, `/v1/settle`, `/v1/settle/:nonce`, `/v1/query`, `/v1/other`, `/other`), so unknown paths or scanner probes never create new series. Rejection `reason`s are mapped to stable codes — the raw message (`amount below price (need 50000, got 10000)`) never becomes a label.
- **Accounting**: a verified payment increments `x402_payments_verified_total` and `x402_revenue_base_units_total` as soon as the nonce is consumed (the money was accepted), while `x402_queries_served_total` only counts when the upstream call succeeded. A `502` therefore shows up as `upstream_errors_total` without a served query.
- **Per process**: metrics live in memory and reset on restart. With several replicas, scrape each one (or aggregate in Prometheus); there is no shared metrics store.
- **JSON snapshot**: `?format=json` (or `Accept: application/json`) returns `{ ok, service, timestamp, counters, histograms, gauges, build }` for dashboards that prefer JSON.
- **Protection**: set `METRICS_TOKEN=<secret>` to require `Authorization: Bearer <token>` (or `X-Metrics-Token: <token>`); missing/wrong tokens get `401` with `WWW-Authenticate: Bearer`. Set `METRICS_ENABLED=false` to make `/metrics` answer `404`.
- `/metrics` is registered outside `/v1/*`, so it is never paywalled; it is counted in `x402_http_requests_total{route="/metrics"}` like any other request (a scrape shows up on the *next* scrape).

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Gateway listen port |
| `HOST` | `0.0.0.0` | Bind address. Set `127.0.0.1` when a TLS reverse proxy (Caddy / nginx) runs on the same host; see [deploy.md](deploy.md) |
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
| `NONCE_STORE` | `memory` | Replay-protection backend: `memory` / `file` / `redis` |
| `NONCE_FILE` | `.data/nonces.json` | JSON file used when `NONCE_STORE=file` |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis connection when `NONCE_STORE=redis` (`redis://`, `rediss://`) |
| `NONCE_KEY_PREFIX` | `jiuku:x402:nonce:` | Redis key prefix when `NONCE_STORE=redis` |
| `METRICS_ENABLED` | `true` | `false` makes `GET /metrics` answer `404` |
| `METRICS_TOKEN` | unset | When set, `/metrics` requires `Authorization: Bearer <token>` (or `X-Metrics-Token`) |

## Production deployment (cloud gateway + private upstream)

The gateway is designed to sit on a small public server while the data service stays on a private machine:

```
Internet (Agents) -> [ Cloud server: Caddy/nginx TLS :443 -> x402 gateway 127.0.0.1:8080 ]
                                |  Tailscale / WireGuard private network
                                v
                     [ Office machine :8090 Jiuku query service ]
```

- Gateway: `docker compose up -d` (or `npm run build && npm start`) with a `.env` that is **not** committed.
- Put TLS on 443 in front (Caddy or nginx), bind the gateway to loopback with `HOST=127.0.0.1`, and keep port `8080` closed in the cloud firewall.
- The upstream address is only reachable over the private network, so medical data never leaves the private perimeter.

**Full runbook: [deploy.md](deploy.md)** — prerequisites (Node, Tailscale), installation, `/etc/jiuku-x402-gateway.env`, the systemd unit, TLS reverse proxy templates, Docker Compose alternative, upgrading, backup/restore, monitoring and alerts, post-deploy smoke test, troubleshooting table and a security checklist.

Deployment assets shipped in this repo:

| File | Purpose |
|---|---|
| [`deploy/jiuku-x402-gateway.service`](deploy/jiuku-x402-gateway.service) | systemd unit: unprivileged `gateway` user, `Restart=on-failure`, SIGTERM graceful stop, hardened sandbox (`ProtectSystem=strict`, only `/var/lib/jiuku-x402-gateway` writable) |
| [`deploy/gateway.env.example`](deploy/gateway.env.example) | production env template for `/etc/jiuku-x402-gateway.env` (loopback bind, file nonce store under `/var/lib`, token-protected metrics) |
| [`deploy/Caddyfile`](deploy/Caddyfile) | Caddy reverse proxy with automatic Let's Encrypt TLS |
| [`deploy/nginx.conf`](deploy/nginx.conf) | nginx + certbot alternative, `/metrics` restricted to loopback / tailnet |

Quick systemd install (see [deploy.md](deploy.md) for the env file and TLS steps):

```bash
sudo cp deploy/jiuku-x402-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now jiuku-x402-gateway
journalctl -u jiuku-x402-gateway -f
```

## Security notes

- **No real patient data** in this repository — the bundled backend returns clearly-labelled synthetic values (`"simulated": true`).
- **No secrets committed** — `.env` is git-ignored; `PAY_TO` is a public receiving address, not a key.
- Replay protection: each authorization nonce is consumed once; the store is pluggable (`NONCE_STORE=memory|file|redis`) — use `file` to survive restarts and `redis` for multi-instance deployments.
- The gateway verifies `amount >= price`, `to == PAY_TO`, the validity window, and the EIP-712 signature before forwarding.
- `PAYMENT-SIGNATURE` is strictly parsed: base64 (or base64url) JSON whose `signature` and `authorization.{from,to,value,validAfter,validBefore,nonce}` are all non-empty strings. Anything else — missing fields, wrong types, arrays, garbage — is rejected with `400 malformed PAYMENT-SIGNATURE` before any signature check runs. Unknown extra fields are ignored for forward compatibility.

## Tests

```bash
npm test
```

Covers: valid payment accepted, underpayment rejected, wrong recipient rejected, expired authorization rejected, tampered signature rejected, nonce replay rejected, settlement (`POST /v1/settle`): facilitator settle call shape, idempotent retries, body/header signature input, facilitator rejection/error handling, disabled mode, nonce lookup, and query-then-settle end-to-end; tiered pricing (`test/pricing.test.ts`): `PRICING_TIERS` parsing and validation, precedence (indicator > endpoint > default), indicator extraction from body vs query string, per-tier `402` quotes, per-tier verification/receipts, `GET /v1/pricing`, nonce price metadata, and settlement re-verification against the recorded tier price; nonce persistence (`test/nonce.test.ts`): `MemoryNonceStore` / `FileNonceStore` / `RedisNonceStore` semantics (consume once, replay rejection, TTL expiry, metadata round-trip), file store restart survival, atomic concurrent writes, fail-closed corrupt file, Redis `SET NX PX` command shape, `SCAN` counting, prefix isolation, AUTH/SELECT from `REDIS_URL`, reconnect after a dropped connection, `NONCE_STORE` parsing, and HTTP replay rejection across a simulated restart; metrics (`test/metrics.test.ts`): counter/histogram registry primitives (label sorting, escaping, cumulative buckets, `+Inf`, sum/count, invalid observations), `normalizeRoute` / `normalizeRejectReason` / `normalizeSettlementOutcome` mapping, Prometheus text output (`HELP`/`TYPE`, build info, runtime gauges), challenge/verification/rejection/replay/malformed/upstream counters, per-tier revenue, settlement outcome counters, bounded route labels for unknown paths, JSON snapshot (`?format=json` and `Accept`), `METRICS_TOKEN` bearer protection and the `METRICS_ENABLED=false` kill switch; challenge generation (`test/challenge.test.ts`): `networkName` for testnet/mainnet/unknown chains, `buildPaymentRequired` default and tier amounts, full `exact` option shape (scheme, resource, mimeType, payTo, asset, timeout, EIP-712 `extra`), uint256-sized amounts, no shared mutable state, and `paymentRequiredHeader` base64 round-trips (ASCII, Unicode/quotes, base64url decodable, deterministic); `PAYMENT-SIGNATURE` parsing (`test/parse-payment.test.ts`): base64 and base64url headers, whitespace tolerance, unknown-field preservation, rejection of empty/garbage/non-JSON/array/null payloads, missing/blank/non-string `signature` and `authorization` fields, and HTTP `400 malformed PAYMENT-SIGNATURE` on `/v1/query` and `/v1/settle` versus `402` for well-formed but unverifiable payments; verification edges (`test/verify-edge.test.ts`): overpayment, caller-supplied tier price (`need`/`got` reason), non-numeric `value`, not-yet-valid authorization, malformed signature.

## Roadmap

- [x] `POST /v1/settle` — optional on-chain settlement via the Kite facilitator
- [x] Pricing tiers per endpoint / indicator
- [x] Pluggable nonce store: file + Redis adapters for restarts and multi-instance deployments
- [x] Agent demo client (`examples/agent-call.ts`)
- [x] Metrics endpoint (`/metrics`)
- [x] Unit tests for challenge generation, `PAYMENT-SIGNATURE` parsing and verification edge cases
- [x] Deployment documentation (`deploy.md`) with systemd unit and reverse proxy templates (`deploy/`)

## License

Apache-2.0
