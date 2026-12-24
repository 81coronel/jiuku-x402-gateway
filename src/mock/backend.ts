import { Hono } from "hono";
import { serve } from "@hono/node-server";

/**
 * Mock Jiuku backend (for the open-source demo ONLY).
 *
 * This mimics the shape of the real Jiuku query service with fully
 * synthetic, de-identified medical indicator data. No real patient data
 * ever enters this repository.
 *
 * The real deployment points UPSTREAM_URL at the actual Jiuku service;
 * this mock exists so anyone can run the full x402 flow end-to-end
 * without access to the production data service.
 */

const app = new Hono();

app.get("/healthz", (c) => c.json({ ok: true, service: "mock-jiuku" }));

app.post("/v1/query", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    indicator?: string;
    cohort?: string;
  };
  const indicator = body.indicator ?? "fasting_glucose";
  const cohort = body.cohort ?? "t2dm-adult";

  // Synthetic values - clearly labelled as simulated.
  const base: Record<string, number> = {
    fasting_glucose: 6.4,
    hba1c: 7.2,
    ldl_c: 2.9,
    systolic_bp: 132,
    bmi: 25.4,
  };
  const value = base[indicator] ?? 1.0;

  return c.json({
    ok: true,
    simulated: true,
    query: { indicator, cohort },
    result: {
      value,
      unit: indicator === "systolic_bp" ? "mmHg" : indicator === "bmi" ? "kg/m2" : "mmol/L",
      percentile: 62,
      cohortSize: 1000,
    },
    note: "Synthetic data for demo only - not real patient data.",
  });
});

serve({ fetch: app.fetch, port: Number(process.env.MOCK_PORT ?? 8090) }, (info) => {
  console.log(`[mock-jiuku] listening on :${info.port}`);
});
