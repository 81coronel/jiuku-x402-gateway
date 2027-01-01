import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { parsePricingTiers } from "../src/pricing.js";

// Config parsers read env once at module load; set a harmless value first so
// importing config.ts cannot fail for an unrelated reason in this test file.
process.env.PAY_TO = "0x1111111111111111111111111111111111111111";
process.env.NONCE_STORE = "memory";

const { parseHost, parseNonceStoreKind, parseBool } = await import(
  "../src/config.js"
);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative: string) => readFileSync(resolve(ROOT, relative), "utf8");

// ---- helpers ----------------------------------------------------------------

/** Parse a KEY=VALUE env file the way systemd's EnvironmentFile= does. */
function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

const envExample = parseEnvFile(read("deploy/gateway.env.example"));
const unit = read("deploy/jiuku-x402-gateway.service");
const caddyfile = read("deploy/Caddyfile");
const nginxConf = read("deploy/nginx.conf");
const deployDoc = read("deploy.md");
const readme = read("README.md");

// A ReadWritePaths= entry from the systemd unit (colon-separated list).
function readWritePaths(): string[] {
  const line = unit
    .split(/\r?\n/)
    .find((l) => l.trim().startsWith("ReadWritePaths="));
  if (!line) return [];
  return line
    .slice(line.indexOf("=") + 1)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

// ---- HOST parsing -----------------------------------------------------------

describe("parseHost", () => {
  it("defaults to all interfaces when unset or blank", () => {
    expect(parseHost(undefined)).toBe("0.0.0.0");
    expect(parseHost("")).toBe("0.0.0.0");
    expect(parseHost("   ")).toBe("0.0.0.0");
  });

  it("accepts loopback, all-interfaces, IPv6 and hostnames, trimming blanks", () => {
    expect(parseHost("127.0.0.1")).toBe("127.0.0.1");
    expect(parseHost(" 127.0.0.1 ")).toBe("127.0.0.1");
    expect(parseHost("0.0.0.0")).toBe("0.0.0.0");
    expect(parseHost("::")).toBe("::");
    expect(parseHost("::1")).toBe("::1");
    expect(parseHost("localhost")).toBe("localhost");
    expect(parseHost("gateway.internal")).toBe("gateway.internal");
  });

  it("rejects whitespace, shell metacharacters and URLs", () => {
    expect(() => parseHost("127.0.0.1; rm -rf /")).toThrow(/Invalid HOST/);
    expect(() => parseHost("http://127.0.0.1")).toThrow(/Invalid HOST/);
    expect(() => parseHost("127.0.0.1 8080")).toThrow(/Invalid HOST/);
    expect(() => parseHost("$(whoami)")).toThrow(/Invalid HOST/);
    expect(() => parseHost("127.0.0.1/24")).toThrow(/Invalid HOST/);
  });
});

// ---- systemd unit -----------------------------------------------------------

describe("systemd unit (deploy/jiuku-x402-gateway.service)", () => {
  it("is a complete unit with the expected sections", () => {
    expect(unit).toMatch(/^\[Unit\]/m);
    expect(unit).toMatch(/^\[Service\]/m);
    expect(unit).toMatch(/^\[Install\]/m);
    expect(unit).toMatch(/^WantedBy=multi-user\.target$/m);
    expect(unit).toMatch(/^Description=.+$/m);
  });

  it("runs the built entrypoint as the gateway user from the install directory", () => {
    expect(unit).toMatch(/^User=gateway$/m);
    expect(unit).toMatch(/^Group=gateway$/m);
    expect(unit).toMatch(/^WorkingDirectory=\/opt\/jiuku-x402-gateway$/m);
    expect(unit).toMatch(
      /^ExecStart=\/usr\/bin\/node \/opt\/jiuku-x402-gateway\/dist\/index\.js$/m,
    );
  });

  it("ExecStart points at the package entrypoint produced by `npm run build`", () => {
    const pkg = JSON.parse(read("package.json")) as {
      main: string;
      scripts: Record<string, string>;
    };
    const execLine = unit.split(/\r?\n/).find((l) => l.startsWith("ExecStart="));
    expect(execLine).toBeDefined();
    // package.json main is dist/index.js relative to the install dir.
    expect(execLine!).toContain(`/opt/jiuku-x402-gateway/${pkg.main}`);
    expect(pkg.scripts.build).toBe("tsc");
  });

  it("loads the production env file and restarts on failure", () => {
    expect(unit).toMatch(/^EnvironmentFile=-\/etc\/jiuku-x402-gateway\.env$/m);
    expect(unit).toMatch(/^Restart=on-failure$/m);
    expect(unit).toMatch(/^RestartSec=\d+$/m);
    expect(unit).toMatch(/^KillSignal=SIGTERM$/m);
    expect(unit).toMatch(/^TimeoutStopSec=\d+$/m);
  });

  it("is hardened: unprivileged, read-only filesystem, single writable state dir", () => {
    expect(unit).toMatch(/^NoNewPrivileges=true$/m);
    expect(unit).toMatch(/^ProtectSystem=strict$/m);
    expect(unit).toMatch(/^ProtectHome=true$/m);
    expect(unit).toMatch(/^PrivateTmp=true$/m);
    expect(readWritePaths()).toEqual(["/var/lib/jiuku-x402-gateway"]);
  });

  it("the writable state dir is where the env file puts the file-backed nonce store", () => {
    // ReadWritePaths is the only place the sandboxed process may write; the
    // NONCE_FILE from the env template must live inside it or the file store
    // fails with EROFS on the first paid call.
    const nonceFile = envExample.NONCE_FILE;
    expect(nonceFile).toBeDefined();
    expect(nonceFile.startsWith("/")).toBe(true);
    expect(readWritePaths()).toContain(dirname(nonceFile));
  });
});

// ---- gateway.env.example ----------------------------------------------------

describe("deploy/gateway.env.example", () => {
  it("binds loopback and a numeric port by default (behind a TLS proxy)", () => {
    expect(parseHost(envExample.HOST)).toBe("127.0.0.1");
    expect(Number(envExample.PORT)).toBeGreaterThan(0);
    expect(Number.isInteger(Number(envExample.PORT))).toBe(true);
  });

  it("points at the Kite network and a valid x402 asset configuration", () => {
    expect(["2368", "2366"]).toContain(envExample.CHAIN_ID);
    expect(envExample.KITE_RPC_URL).toMatch(/^https:\/\//);
    expect(envExample.PAY_TO).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(envExample.ASSET_ADDRESS).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(envExample.ASSET_NAME).toBeTruthy();
    expect(Number(envExample.ASSET_DECIMALS)).toBe(6);
    expect(Number(envExample.PRICE_USD)).toBeGreaterThan(0);
  });

  it("PRICING_TIERS parses with the real pricing parser and sets a default tier", () => {
    const tiers = parsePricingTiers(
      envExample.PRICING_TIERS,
      Number(envExample.PRICE_USD),
    );
    expect(tiers.defaultUsd).toBeGreaterThan(0);
    // The template demonstrates every tier kind so operators see the syntax.
    expect(Object.keys(tiers.indicators).length).toBeGreaterThan(0);
    expect(Object.keys(tiers.endpoints).length).toBeGreaterThan(0);
    for (const price of [
      ...Object.values(tiers.indicators),
      ...Object.values(tiers.endpoints),
    ]) {
      expect(price).toBeGreaterThan(0);
    }
  });

  it("modes and store selection are accepted by the production parsers", () => {
    expect(["local", "facilitator"]).toContain(envExample.VERIFY_MODE);
    expect(["disabled", "facilitator"]).toContain(envExample.SETTLE_MODE);
    expect(parseNonceStoreKind(envExample.NONCE_STORE)).toBe("file");
    expect(envExample.NONCE_FILE).toMatch(/^\/var\/lib\/jiuku-x402-gateway\//);
    expect(Number(envExample.NONCE_TTL_SECONDS)).toBeGreaterThan(0);
  });

  it("metrics are enabled and token-protected, with a non-empty placeholder", () => {
    expect(parseBool(envExample.METRICS_ENABLED, true)).toBe(true);
    expect(envExample.METRICS_TOKEN).toBeTruthy();
    expect(envExample.METRICS_TOKEN).not.toBe(envExample.PAY_TO);
  });

  it("upstream is an http URL reachable only over the private network", () => {
    expect(envExample.UPSTREAM_URL).toMatch(/^http:\/\//);
    // Template value must NOT be a real-looking public deployment address:
    // it stays on loopback / documentation naming, the operator fills the rest.
    expect(envExample.UPSTREAM_URL).not.toMatch(/^https:\/\//);
  });

  it("contains no real secret-looking literals committed by accident", () => {
    // Guard against pasting a private key or a bearer token with obvious shape.
    const raw = read("deploy/gateway.env.example");
    expect(raw).not.toMatch(/0x[0-9a-fA-F]{64}/); // private key
    expect(raw).not.toMatch(/sk-[A-Za-z0-9]{20,}/);
    expect(raw).not.toMatch(/ghp_[A-Za-z0-9]{20,}/);
  });
});

// ---- reverse proxy templates -------------------------------------------------

describe("TLS reverse proxy templates", () => {
  it("Caddyfile proxies to the gateway on loopback with automatic TLS", () => {
    expect(caddyfile).toMatch(/^\S+\.\S+ \{/m); // site block with a hostname
    expect(caddyfile).toMatch(/reverse_proxy 127\.0\.0\.1:8080/);
    expect(caddyfile).toMatch(/encode\s+/);
  });

  it("nginx.conf terminates TLS and proxies to the same loopback upstream", () => {
    expect(nginxConf).toMatch(/listen 443 ssl/);
    expect(nginxConf).toMatch(/ssl_certificate\s+\S+/);
    expect(nginxConf).toMatch(/ssl_certificate_key\s+\S+/);
    expect(nginxConf).toMatch(/proxy_pass http:\/\/127\.0\.0\.1:8080;/);
    expect(nginxConf).toMatch(/listen 80;/);
    expect(nginxConf).toMatch(/return 301 https:\/\//);
  });

  it("both proxies forward the Host header and keep /metrics restricted", () => {
    expect(nginxConf).toMatch(/proxy_set_header Host \$host;/);
    expect(nginxConf).toMatch(/location = \/metrics \{[\s\S]*?deny all;/);
    expect(nginxConf).toMatch(/100\.64\.0\.0\/10/); // Tailscale CGNAT range
    expect(caddyfile).toMatch(/header_up X-Forwarded-Proto \{scheme\}/);
    expect(caddyfile).toMatch(/\/metrics/); // documented hook for restricting it
  });

  it("both proxy configs target loopback only (never an external host)", () => {
    for (const conf of [caddyfile, nginxConf]) {
      const upstreams = [
        ...conf.matchAll(/(?:proxy_pass|reverse_proxy)\s+([^\s;]+)/g),
      ].map((m) => m[1]);
      expect(upstreams.length).toBeGreaterThan(0);
      for (const target of upstreams) {
        // Caddy writes upstreams without a scheme (127.0.0.1:8080), nginx with.
        expect(target).toMatch(/^(?:http:\/\/)?127\.0\.0\.1:8080$/);
      }
    }
  });
});

// ---- deploy.md -------------------------------------------------------------

describe("deploy.md", () => {
  it("covers the full operator lifecycle", () => {
    const sections = [
      /## 1\. Prerequisites/,
      /## 2\. Install the application/,
      /## 3\. Configure/,
      /## 4\. Run it with systemd/,
      /## 5\. Put TLS in front/,
      /## 6\. Docker Compose alternative/,
      /## 7\. Upgrading/,
      /## 8\. Backup and restore/,
      /## 9\. Monitoring/,
      /## 10\. Smoke test after deploy/,
      /## 11\. Troubleshooting/,
      /## 12\. Security checklist/,
    ];
    for (const heading of sections) {
      expect(deployDoc).toMatch(heading);
    }
  });

  it("references the real asset files that ship in deploy/", () => {
    expect(deployDoc).toContain("deploy/jiuku-x402-gateway.service");
    expect(deployDoc).toContain("deploy/gateway.env.example");
    expect(deployDoc).toContain("deploy/Caddyfile");
    expect(deployDoc).toContain("deploy/nginx.conf");
    // every referenced template exists on disk
    expect(read("deploy/jiuku-x402-gateway.service")).toBeTruthy();
    expect(caddyfile).toBeTruthy();
    expect(nginxConf).toBeTruthy();
  });

  it("documents the operational commands an operator will actually run", () => {
    for (const cmd of [
      "systemctl enable --now jiuku-x402-gateway",
      "systemctl restart jiuku-x402-gateway",
      "journalctl -u jiuku-x402-gateway",
      "curl -sS http://127.0.0.1:8080/healthz",
      "npm run example",
      "docker compose up -d --build",
      "tailscale up",
    ]) {
      expect(deployDoc).toContain(cmd);
    }
  });

  it("explains the security boundary: loopback bind, tailnet upstream, token metrics", () => {
    expect(deployDoc).toMatch(/HOST=127\.0\.0\.1/);
    expect(deployDoc).toMatch(/Tailscale IP/);
    expect(deployDoc).toMatch(/METRICS_TOKEN/);
    expect(deployDoc).toMatch(/no private key|never put a funded key/i);
  });

  it("keeps the systemd hardening path in sync with the unit file", () => {
    expect(deployDoc).toContain("/var/lib/jiuku-x402-gateway");
    expect(deployDoc).toContain("ProtectSystem=strict");
    expect(deployDoc).toContain("ReadWritePaths");
    // the directory named in the doc is exactly the one in the unit
    expect(readWritePaths()).toEqual(["/var/lib/jiuku-x402-gateway"]);
  });

  it("smoke test commands reference the same free endpoints the app exposes", () => {
    expect(deployDoc).toContain("/healthz");
    expect(deployDoc).toContain("/v1/pricing");
    expect(deployDoc).toContain("/v1/query");
    expect(deployDoc).toContain("/metrics");
  });
});

// ---- README wiring ----------------------------------------------------------

describe("README deployment section", () => {
  it("links to deploy.md and the deploy/ templates", () => {
    expect(readme).toContain("deploy.md");
    expect(readme).toContain("deploy/jiuku-x402-gateway.service");
  });

  it("documents the HOST variable next to PORT", () => {
    expect(readme).toMatch(/\|\s*`HOST`\s*\|/);
  });

  it("marks the deployment documentation item as done in the Roadmap", () => {
    expect(readme).toMatch(/- \[x\] Deploy(ment)? documentation/i);
  });
});
