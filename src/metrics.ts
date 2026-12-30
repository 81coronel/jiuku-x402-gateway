/**
 * Process-local metrics for the Jiuku x402 gateway.
 *
 * Zero dependencies: a tiny counter / histogram registry that renders the
 * Prometheus text exposition format (version 0.0.4) and, on request, a JSON
 * snapshot. Metrics are per-process; if you run several gateway replicas,
 * scrape each one (or aggregate in Prometheus) rather than expecting a
 * shared view.
 *
 * Label cardinality is kept bounded on purpose:
 *   - `route`  comes from `normalizeRoute()` (unknown /v1 paths collapse to
 *              "/v1/other") so a scanner cannot create unbounded series;
 *   - `reason` comes from `normalizeRejectReason()` (the raw verification
 *              message embeds amounts, so it is mapped to a stable code).
 *
 * This module only holds the registry and the metric definitions. The HTTP
 * endpoint lives in app.ts (`GET /metrics`), which also collects the runtime
 * gauges (nonce count, settlement count, uptime, build info) from the
 * payment modules - keeping the dependency arrow one-way (app -> metrics)
 * and avoiding an import cycle with settle.ts.
 */

export type LabelValues = Record<string, string | number>;

export interface LabeledValue {
  labels: LabelValues;
  value: number;
}

export interface HistogramSeriesSnapshot {
  labels: LabelValues;
  count: number;
  sum: number;
  buckets: Array<{ le: string; count: number }>;
}

export interface GaugeSample {
  labels?: LabelValues;
  value: number;
}

export interface GaugeDefinition {
  name: string;
  help: string;
  samples: GaugeSample[];
}

/** Default latency buckets (seconds) for HTTP and facilitator calls. */
export const DEFAULT_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

// ---- formatting helpers -----------------------------------------------------

/** Escape a Prometheus label value (backslash, double quote, newline). */
export function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
}

function normalizeLabels(labels: LabelValues): LabelValues {
  const out: LabelValues = {};
  for (const key of Object.keys(labels).sort()) {
    // Label values are always strings (Prometheus semantics); numbers such as
    // HTTP status codes are stringified once so text and JSON output agree.
    out[key] = String(labels[key]);
  }
  return out;
}

function labelKey(labels: LabelValues): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}\u0000${String(labels[k])}`)
    .join("\u0001");
}

function formatLabels(labels: LabelValues, extra?: Record<string, string>): string {
  const parts: string[] = [];
  for (const key of Object.keys(labels).sort()) {
    parts.push(`${key}="${escapeLabelValue(String(labels[key]))}"`);
  }
  if (extra) {
    for (const key of Object.keys(extra).sort()) {
      parts.push(`${key}="${escapeLabelValue(extra[key])}"`);
    }
  }
  return parts.length ? `{${parts.join(",")}}` : "";
}

/** Compact number formatting: integers verbatim, floats trimmed to 6 places. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return value > 0 ? "+Inf" : "-Inf";
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

// ---- metric types -----------------------------------------------------------

export class Counter {
  readonly type = "counter" as const;
  private readonly series = new Map<string, LabeledValue>();

  constructor(
    readonly name: string,
    readonly help: string,
  ) {}

  /** Add `value` (>= 0, default 1) to the series identified by `labels`. */
  inc(labels: LabelValues = {}, value = 1): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(
        `Counter ${this.name}.inc expects a finite value >= 0, got ${value}`,
      );
    }
    const key = labelKey(labels);
    const existing = this.series.get(key);
    if (existing) {
      existing.value += value;
    } else {
      this.series.set(key, { labels: normalizeLabels(labels), value });
    }
  }

  /** Current value for `labels` (0 when the series was never touched). */
  get(labels: LabelValues = {}): number {
    return this.series.get(labelKey(labels))?.value ?? 0;
  }

  reset(): void {
    this.series.clear();
  }

  snapshot(): LabeledValue[] {
    return Array.from(this.series.values()).map((s) => ({
      labels: { ...s.labels },
      value: s.value,
    }));
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const series of this.snapshot()) {
      lines.push(
        `${this.name}${formatLabels(series.labels)} ${formatNumber(series.value)}`,
      );
    }
    return lines;
  }
}

export class Histogram {
  readonly type = "histogram" as const;
  private readonly bounds: number[];
  private readonly series = new Map<
    string,
    { labels: LabelValues; buckets: number[]; count: number; sum: number }
  >();

  constructor(
    readonly name: string,
    readonly help: string,
    buckets: readonly number[] = DEFAULT_BUCKETS,
  ) {
    const sorted = Array.from(buckets).filter((b) => Number.isFinite(b) && b > 0);
    sorted.sort((a, b) => a - b);
    this.bounds = sorted;
  }

  observe(labels: LabelValues = {}, value: number): void {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(
        `Histogram ${this.name}.observe expects a finite value >= 0, got ${value}`,
      );
    }
    const key = labelKey(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = {
        labels: normalizeLabels(labels),
        buckets: new Array(this.bounds.length).fill(0),
        count: 0,
        sum: 0,
      };
      this.series.set(key, entry);
    }
    for (let i = 0; i < this.bounds.length; i++) {
      if (value <= this.bounds[i]) entry.buckets[i] += 1;
    }
    entry.count += 1;
    entry.sum += value;
  }

  reset(): void {
    this.series.clear();
  }

  snapshot(): HistogramSeriesSnapshot[] {
    return Array.from(this.series.values()).map((s) => ({
      labels: { ...s.labels },
      count: s.count,
      sum: s.sum,
      buckets: this.bounds.map((le, i) => ({
        le: String(le),
        count: s.buckets[i],
      })),
    }));
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const series of this.snapshot()) {
      for (const bucket of series.buckets) {
        lines.push(
          `${this.name}_bucket${formatLabels(series.labels, { le: bucket.le })} ${bucket.count}`,
        );
      }
      lines.push(
        `${this.name}_bucket${formatLabels(series.labels, { le: "+Inf" })} ${series.count}`,
      );
      lines.push(`${this.name}_sum${formatLabels(series.labels)} ${formatNumber(series.sum)}`);
      lines.push(`${this.name}_count${formatLabels(series.labels)} ${series.count}`);
    }
    return lines;
  }
}

export class MetricsRegistry {
  private readonly counters: Counter[] = [];
  private readonly histograms: Histogram[] = [];

  counter(name: string, help: string): Counter {
    const metric = new Counter(name, help);
    this.counters.push(metric);
    return metric;
  }

  histogram(
    name: string,
    help: string,
    buckets: readonly number[] = DEFAULT_BUCKETS,
  ): Histogram {
    const metric = new Histogram(name, help, buckets);
    this.histograms.push(metric);
    return metric;
  }

  reset(): void {
    for (const c of this.counters) c.reset();
    for (const h of this.histograms) h.reset();
  }

  /** JSON-friendly view (used by `GET /metrics?format=json`). */
  snapshot(): {
    counters: Record<string, LabeledValue[]>;
    histograms: Record<string, HistogramSeriesSnapshot[]>;
  } {
    const counters: Record<string, LabeledValue[]> = {};
    for (const c of this.counters) counters[c.name] = c.snapshot();
    const histograms: Record<string, HistogramSeriesSnapshot[]> = {};
    for (const h of this.histograms) histograms[h.name] = h.snapshot();
    return { counters, histograms };
  }

  /** Render the Prometheus text exposition format (0.0.4). */
  render(): string {
    const lines: string[] = [];
    for (const c of this.counters) lines.push(...c.render());
    for (const h of this.histograms) lines.push(...h.render());
    return lines.length ? lines.join("\n") + "\n" : "";
  }
}

/** Render gauge definitions in the Prometheus text format. */
export function renderGauges(gauges: GaugeDefinition[]): string {
  const lines: string[] = [];
  for (const gauge of gauges) {
    lines.push(`# HELP ${gauge.name} ${gauge.help}`);
    lines.push(`# TYPE ${gauge.name} gauge`);
    for (const sample of gauge.samples) {
      lines.push(
        `${gauge.name}${formatLabels(sample.labels ?? {})} ${formatNumber(sample.value)}`,
      );
    }
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}

// ---- label normalisation ----------------------------------------------------

/**
 * Map a request path to a bounded `route` label.
 * Known endpoints keep their name; unknown /v1 paths collapse to "/v1/other"
 * so a scanner probing random URLs cannot explode label cardinality.
 */
export function normalizeRoute(pathname: string): string {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  switch (path) {
    case "/healthz":
      return "/healthz";
    case "/metrics":
      return "/metrics";
    case "/v1/pricing":
      return "/v1/pricing";
    case "/v1/settle":
      return "/v1/settle";
    case "/v1/query":
      return "/v1/query";
    default:
      break;
  }
  if (path.startsWith("/v1/settle/")) return "/v1/settle/:nonce";
  if (path.startsWith("/v1/")) return "/v1/other";
  return "/other";
}

/**
 * Map a verification failure reason to a stable, low-cardinality code.
 * Raw reasons like "amount below price (need 50000, got 10000)" embed
 * amounts and must not become a label value.
 */
export function normalizeRejectReason(reason: string | undefined): string {
  const r = (reason ?? "").trim();
  if (!r) return "unknown";
  if (r.startsWith("amount below price")) return "amount_below_price";
  if (r === "recipient mismatch") return "recipient_mismatch";
  if (r === "authorization outside time window") return "outside_time_window";
  if (r === "signature invalid" || r.startsWith("signature verification failed")) {
    return "invalid_signature";
  }
  if (r === "invalid value") return "invalid_value";
  if (r === "facilitator rejected payment") return "facilitator_rejected";
  if (r.startsWith("facilitator verify ")) return "facilitator_error";
  if (r.startsWith("facilitator unreachable")) return "facilitator_unreachable";
  return "other";
}

/** Map a settlement outcome to a stable label value. */
export function normalizeSettlementOutcome(result: {
  ok: boolean;
  alreadySettled?: boolean;
  status?: number;
}): "settled" | "already_settled" | "rejected" | "failed" {
  if (result.ok) return result.alreadySettled ? "already_settled" : "settled";
  return result.status === 402 ? "rejected" : "failed";
}

// ---- metric definitions (single process-wide registry) ----------------------

export const registry = new MetricsRegistry();

export const httpRequests = registry.counter(
  "x402_http_requests_total",
  "Total HTTP requests handled, by normalised route, method and status code.",
);

export const httpRequestDuration = registry.histogram(
  "x402_http_request_duration_seconds",
  "HTTP request duration in seconds, by normalised route.",
);

export const paymentChallenges = registry.counter(
  "x402_payment_challenges_total",
  "402 payment challenges issued (unpaid requests), by matched pricing tier.",
);

export const paymentsVerified = registry.counter(
  "x402_payments_verified_total",
  "Payments accepted after EIP-3009 verification, by matched pricing tier.",
);

export const paymentsRejected = registry.counter(
  "x402_payments_rejected_total",
  "Payments rejected during verification, by normalised reason code.",
);

export const replaysRejected = registry.counter(
  "x402_replays_rejected_total",
  "Paid retries rejected because the authorization nonce was already spent.",
);

export const malformedPayments = registry.counter(
  "x402_malformed_payments_total",
  "Requests with a missing or unparseable PAYMENT-SIGNATURE, by endpoint (query|settle).",
);

export const queriesServed = registry.counter(
  "x402_queries_served_total",
  "Paid queries forwarded to the upstream query service, by matched pricing tier.",
);

export const upstreamErrors = registry.counter(
  "x402_upstream_errors_total",
  "Paid queries that failed because the upstream query service was unavailable.",
);

export const revenueBaseUnits = registry.counter(
  "x402_revenue_base_units_total",
  "Total verified payment amount in asset base units, by matched pricing tier.",
);

export const settlements = registry.counter(
  "x402_settlements_total",
  "Settlement attempts by outcome (settled|already_settled|rejected|failed|disabled).",
);

export const settlementDuration = registry.histogram(
  "x402_settlement_duration_seconds",
  "Time spent in POST /v1/settle (local re-verification + facilitator call), by outcome.",
);

/** Reset every metric (tests only). */
export function resetMetrics(): void {
  registry.reset();
}
