import { serve } from "@hono/node-server";
import { config } from "./config.js";
import { app } from "./app.js";

/**
 * Jiuku x402 Gateway - server bootstrap.
 * Routes and handlers live in app.ts; this file only binds the port.
 */

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(
    `[jiuku-x402-gateway] listening on :${info.port} ` +
      `(chainId ${config.chainId}, payTo ${config.payTo}, ` +
      `upstream ${config.upstreamUrl}, verify ${config.verifyMode}, ` +
      `settle ${config.settleMode}, pricing default $${config.pricing.defaultUsd} ` +
      `(${Object.keys(config.pricing.indicators).length} indicator / ` +
      `${Object.keys(config.pricing.endpoints).length} endpoint tiers))`,
  );
});
