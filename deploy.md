# Deploying the Jiuku x402 Gateway

This document walks through a production deployment: a small public cloud host
runs the gateway, and the private Jiuku query service stays on an intranet
machine reached over Tailscale / WireGuard.

```
Internet (AI Agents)
        |  HTTPS 443
        v
[ Cloud host: Caddy / nginx (TLS) ] -> 127.0.0.1:8080 [ x402 gateway (systemd) ]
                                                    |
                                                    |  Tailscale / WireGuard
                                                    v
                                     [ Jiuku host: 8090 query service ]
```

Two supported ways to run the gateway:

| Mode | Files | When |
|---|---|---|
| **systemd** (this document) | `deploy/jiuku-x402-gateway.service`, `deploy/gateway.env.example` | Linux host without Docker, full control, log via journald |
| **Docker Compose** | `Dockerfile`, `docker-compose.yml` | Quick start / demo; swap the mock backend for the real upstream |

Both read the same environment variables (see the Configuration table in
[README.md](README.md)) — only the process supervisor differs.

---

## 1. Prerequisites

On the destination host (tested on Ubuntu 22.04 / Debian 12, Node 20+):

```bash
# Node.js 20+ (NodeSource example for Debian/Ubuntu)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git caddy   # caddy optional, nginx alternative below
node -v    # v20 or newer

# Private network to the Jiuku host
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
tailscale status            # note the 100.x.y.z address of this host
```

The gateway host must be able to reach the Jiuku host on its private address:

```bash
curl -sS -m 5 http://100.x.y.z:8090/health     # whatever the Jiuku service exposes
```

> The gateway does **not** need an on-chain wallet or private key. It only
> verifies EIP-3009 signatures; `PAY_TO` is a public receiving address. Keep it
> that way: never put a funded key on the public gateway host.

---

## 2. Install the application

```bash
# system user + directories
sudo useradd --system --user-group --home-dir /opt/jiuku-x402-gateway --shell /usr/sbin/nologin gateway || true
sudo mkdir -p /opt/jiuku-x402-gateway /var/lib/jiuku-x402-gateway
sudo chown -R gateway:gateway /opt/jiuku-x402-gateway /var/lib/jiuku-x402-gateway

# code (clone or copy the release you want to run)
sudo -u gateway git clone https://github.com/81coronel/jiuku-x402-gateway.git /opt/jiuku-x402-gateway
cd /opt/jiuku-x402-gateway
sudo -u gateway npm ci
sudo -u gateway npm run build
sudo -u gateway npm test        # optional smoke check: 171+ tests, all green
```

`dist/` is produced by `npm run build` (tsc). The unit runs
`node /opt/jiuku-x402-gateway/dist/index.js`.

---

## 3. Configure

```bash
sudo cp /opt/jiuku-x402-gateway/deploy/gateway.env.example /etc/jiuku-x402-gateway.env
sudo chown root:gateway /etc/jiuku-x402-gateway.env
sudo chmod 0640 /etc/jiuku-x402-gateway.env
sudo nano /etc/jiuku-x402-gateway.env
```

Fill in at minimum:

| Variable | Value on the cloud host |
|---|---|
| `HOST` | `127.0.0.1` — only the local TLS proxy may reach the gateway |
| `PORT` | `8080` |
| `CHAIN_ID` | `2368` testnet / `2366` mainnet |
| `PAY_TO` | your receiving wallet address |
| `ASSET_ADDRESS` / `ASSET_NAME` | `pieUSD` on testnet, `USDC.e` on mainnet (set both consistently) |
| `PRICING_TIERS` | your tier table, e.g. `default=0.01,indicator:hba1c=0.05,indicator:ldl_c=0.03,endpoint:/v1/query=0.02` |
| `VERIFY_MODE` | `local` (no outbound call on the hot path) |
| `SETTLE_MODE` | `disabled` until you are ready to broadcast; then `facilitator` |
| `UPSTREAM_URL` | the **Tailscale IP** of the Jiuku host: `http://100.x.y.z:8090` |
| `NONCE_STORE` | `file` with `NONCE_FILE=/var/lib/jiuku-x402-gateway/nonces.json` (or `redis`) |
| `METRICS_TOKEN` | a long random string; `/metrics` requires it as `Authorization: Bearer …` |

Validate the file loads cleanly (a typo in `PRICING_TIERS`, `NONCE_STORE` or
`METRICS_ENABLED` throws at boot, by design):

```bash
sudo -u gateway env $(grep -v '^#' /etc/jiuku-x402-gateway.env | xargs) \
  node /opt/jiuku-x402-gateway/dist/index.js
# -> [jiuku-x402-gateway] listening on 127.0.0.1:8080 (...)
# Ctrl-C, then continue with systemd
```

> **Secrets**: `/etc/jiuku-x402-gateway.env` is `root:gateway 0640`, outside
> the repository. Never commit it, and never put the real intranet address in
> `docker-compose.yml` or `README.md` — only in this env file.

---

## 4. Run it with systemd

```bash
sudo cp /opt/jiuku-x402-gateway/deploy/jiuku-x402-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now jiuku-x402-gateway
sudo systemctl status jiuku-x402-gateway
journalctl -u jiuku-x402-gateway -f
```

The unit:

- runs as `gateway` (`User=gateway`), working directory `/opt/jiuku-x402-gateway`;
- reads `/etc/jiuku-x402-gateway.env` (`EnvironmentFile=-…`, missing file tolerated);
- restarts on failure (`Restart=on-failure`, `RestartSec=3`);
- stops with `SIGTERM` — `src/index.ts` closes the HTTP server and the nonce
  store before exiting (`TimeoutStopSec=15`);
- hardens the sandbox: `ProtectSystem=strict`, `ProtectHome=true`,
  `NoNewPrivileges=true`, private `/tmp` and devices, and the **only** writable
  path is `/var/lib/jiuku-x402-gateway` (`ReadWritePaths=`) — that is where the
  file-backed nonce store lives.

If you set `NONCE_FILE` somewhere else, add that directory to `ReadWritePaths`
or the file store will fail with `EROFS` at the first paid request.

Check it is alive:

```bash
curl -sS http://127.0.0.1:8080/healthz | jq .
curl -sS http://127.0.0.1:8080/v1/pricing | jq .      # free, lists tiers
curl -sS -H "Authorization: Bearer $METRICS_TOKEN" http://127.0.0.1:8080/metrics | head
```

`/healthz` reports `nonceStore`, `noncesTracked`, `pricing` and the active
modes; use it for the load balancer / uptime check.

---

## 5. Put TLS in front (Caddy or nginx)

Agents call an HTTPS URL; the gateway itself speaks plain HTTP on loopback.
Pick one template in `deploy/`:

**Caddy** (automatic Let's Encrypt certificate, simplest):

```bash
sudo cp /opt/jiuku-x402-gateway/deploy/Caddyfile /etc/caddy/Caddyfile
sudo sed -i 's/gateway.example.com/your.domain.tld/' /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

**nginx** (certbot for certificates):

```bash
sudo cp /opt/jiuku-x402-gateway/deploy/nginx.conf /etc/nginx/sites-available/jiuku-x402
sudo sed -i 's/gateway.example.com/your.domain.tld/g' /etc/nginx/sites-available/jiuku-x402
sudo ln -sf /etc/nginx/sites-available/jiuku-x402 /etc/nginx/sites-enabled/jiuku-x402
sudo certbot --nginx -d your.domain.tld
sudo nginx -t && sudo systemctl reload nginx
```

Both templates keep the x402 headers (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`,
`X-Payment-Receipt`, `X-Settlement-*`) untouched and forward `/metrics` only
from loopback / the tailnet.

Firewall: allow **443** (and 80 for the ACME challenge) publicly; do **not**
open 8080 — `HOST=127.0.0.1` already prevents it from listening externally.

---

## 6. Docker Compose alternative

```bash
cp .env.example .env        # edit PAY_TO, UPSTREAM_URL, PRICING_TIERS ...
docker compose up -d --build
docker compose logs -f gateway
```

`docker-compose.yml` already defaults to `NONCE_STORE=file` with a named volume
(`gateway-data` → `/app/.data`) so nonces survive container restarts. Point
`UPSTREAM_URL` at the Jiuku host's Tailscale address and remove the
`mock-jiuku` service (or leave it for demos). To expose the gateway, either
publish `127.0.0.1:8080:8080` and run the same Caddy/nginx in front, or add a
TLS terminator container.

---

## 7. Upgrading

```bash
cd /opt/jiuku-x402-gateway
sudo -u gateway git fetch --tags
sudo -u gateway git checkout v0.2.0        # or main
sudo -u gateway npm ci
sudo -u gateway npm run build
sudo -u gateway npm test
sudo systemctl restart jiuku-x402-gateway
journalctl -u jiuku-x402-gateway -n 50 --no-pager
```

Zero-downtime is not required for this gateway (agents retry on connection
errors); a restart loses only in-flight requests. The file/Redis nonce store
survives the restart, so a spent authorization cannot be replayed across a
deploy. If you run more than one instance behind a load balancer, switch to
`NONCE_STORE=redis` **before** scaling out.

---

## 8. Backup and restore

What is worth backing up:

| Item | Where | Why |
|---|---|---|
| `/etc/jiuku-x402-gateway.env` | cloud host | config + secrets (store encrypted) |
| `/var/lib/jiuku-x402-gateway/nonces.json` | cloud host | replay-protection window only (TTL ~10 min) — losing it is low risk but back it up with the config |
| settlement records | in-process memory | **not persisted**; `GET /v1/settle/:nonce` only knows nonces settled by the current process — the on-chain tx is the source of truth |

```bash
# nightly tar of config + nonce state to a root-only location
sudo tar czf /var/backups/jiuku-x402-$(date +%F).tgz \
  /etc/jiuku-x402-gateway.env /var/lib/jiuku-x402-gateway
```

Restore = untar, `chown -R gateway:gateway /var/lib/jiuku-x402-gateway`,
`systemctl restart jiuku-x402-gateway`.

For Redis (`NONCE_STORE=redis`) use a standard Redis snapshot / AOF policy;
keys carry the `NONCE_KEY_PREFIX` prefix and expire on their own.

---

## 9. Monitoring

- **Liveness**: `GET /healthz` → `200 { ok: true, … }` (no payment required).
- **Prometheus**: scrape `GET /metrics` every 15–30 s. With `METRICS_TOKEN`
  set, configure `authorization: { credentials: <token> }` on the scrape job
  (or pass `X-Metrics-Token`). Use `?format=json` or `Accept: application/json`
  for a JSON snapshot.
- Useful alerts:
  - `up == 0` for 2 m → process down;
  - `rate(x402_upstream_errors_total[5m]) > 0` → Jiuku / tunnel is unreachable;
  - `rate(x402_replays_rejected_total[5m]) > 0` → a client is replaying signed
    authorizations (or has a bug); investigate, don't page;
  - `rate(x402_settlements_total{outcome="failed"}[5m]) > 0` → facilitator
    settle calls are failing;
  - `rate(x402_payment_challenges_total[5m])` high but `x402_payments_verified_total`
    ~0 → agents are hitting 402 and not paying (pricing / asset mismatch).

Minimal scrape config:

```yaml
scrape_configs:
  - job_name: jiuku-x402-gateway
    scheme: https
    metrics_path: /metrics
    authorization:
      credentials: "<METRICS_TOKEN>"
    static_configs:
      - targets: ["gateway.example.com"]
```

Logs go to journald (`journalctl -u jiuku-x402-gateway`); the startup line
prints the effective chain, payTo, upstream, verify/settle mode, nonce store,
pricing tiers and metrics mode — check it after every deploy.

---

## 10. Smoke test after deploy

With the gateway reachable at `https://your.domain.tld`:

```bash
# 1) free endpoints
curl -sS https://your.domain.tld/healthz
curl -sS https://your.domain.tld/v1/pricing

# 2) a paid query must challenge with 402 + PAYMENT-REQUIRED
curl -sS -i "https://your.domain.tld/v1/query?cohort=demo&indicator=hba1c" | head -20

# 3) full agent flow (402 -> EIP-3009 sign -> retry -> 200)
GATEWAY_URL=https://your.domain.tld AGENT_PRIVATE_KEY=0x<funded-test-key> \
  npm run example
```

`npm run example` prints the receipt on success (`x-payment-receipt`,
including `tier` and `priceUsd`). Then verify one settlement:

```bash
curl -sS https://your.domain.tld/v1/settle/<nonce>    # -> txHash once settled
```

---

## 11. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| `EADDRINUSE` on start | another process on 8080; `ss -ltnp \| grep 8080` |
| `bind EADDRNOTAVAIL` | `HOST` is not an address of this interface; use `127.0.0.1` or `0.0.0.0` |
| `EROFS` on the first paid call | `NONCE_FILE` outside `ReadWritePaths=`; move it under `/var/lib/jiuku-x402-gateway` or widen the unit |
| `nonce store file is not valid JSON` | `nonces.json` corrupted (partial write / disk full). Do **not** delete it blindly: move it aside, inspect, restart — replay protection fails closed by design |
| `402` but agents say amount is wrong | `PRICING_TIERS` vs `ASSET_DECIMALS` mismatch; `/v1/pricing` shows the effective base-unit prices |
| `502 upstream unavailable` | tunnel down or `UPSTREAM_URL` wrong; `journalctl` shows the fetch error |
| `settlement failed: disabled` | `SETTLE_MODE=disabled`; set `facilitator` and restart |
| `/metrics` → 404 | `METRICS_ENABLED=false` in the env file |
| `/metrics` → 401 | missing/invalid `Authorization: Bearer <METRICS_TOKEN>` |
| TLS handshake fails | DNS A record not pointing at this host, or port 443 blocked in the provider firewall |

---

## 12. Security checklist

- [ ] `.env` / `/etc/jiuku-x402-gateway.env` never committed (`git status` clean, `.gitignore` covers `.env*`)
- [ ] `HOST=127.0.0.1`, port 8080 not opened in the firewall
- [ ] TLS on 443 via Caddy / nginx; HTTP redirects to HTTPS
- [ ] `METRICS_TOKEN` set and long (≥32 random chars); `/metrics` restricted to loopback / tailnet
- [ ] `PAY_TO` is the intended receiving wallet; asset address matches the network (testnet vs mainnet)
- [ ] `NONCE_STORE=file` or `redis` (not `memory`) for anything long-lived
- [ ] `UPSTREAM_URL` is a private (Tailscale / WireGuard) address, never a public URL
- [ ] `SETTLE_MODE=disabled` until the facilitator flow is tested; then enable and watch `x402_settlements_total`
- [ ] no private key on the gateway host (verification needs none)
- [ ] backups of the env file exist, encrypted; systemd unit hardening intact
