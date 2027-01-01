import { serve } from "@hono/node-server";
import { config } from "./config.js";
import { app } from "./app.js";
import { closeNonceStore } from "./payment/nonce.js";

/**
 * Jiuku x402 Gateway - server bootstrap.
 * Routes and handlers live in app.ts; this file only binds the port and
 * wires graceful shutdown (close the nonce store's sockets/handles).
 */

const server = serve(
  { fetch: app.fetch, port: config.port, hostname: config.host },
  (info) => {
    console.log(
      `[jiuku-x402-gateway] listening on ${config.host}:${info.port} ` +
        `(chainId ${config.chainId}, payTo ${config.payTo}, ` +
        `upstream ${config.upstreamUrl}, verify ${config.verifyMode}, ` +
        `settle ${config.settleMode}, nonce store ${config.nonceStore}` +
        `${config.nonceStore === "file" ? ` (${config.nonceFile})` : ""}` +
        `${config.nonceStore === "redis" ? ` (${config.nonceKeyPrefix}*)` : ""}, ` +
        `pricing default $${config.pricing.defaultUsd} ` +
        `(${Object.keys(config.pricing.indicators).length} indicator / ` +
        `${Object.keys(config.pricing.endpoints).length} endpoint tiers), ` +
        `metrics ${config.metricsEnabled ? (config.metricsToken ? "on (token-protected)" : "on") : "off"})`,
    );
  },
);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[jiuku-x402-gateway] ${signal} received, shutting down`);
  server.close();
  await closeNonceStore().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
