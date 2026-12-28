/**
 * Pricing tiers per endpoint / indicator.
 *
 * The gateway used to charge one flat PRICE_USD for every call. This module
 * adds an optional tier table so that, for example, an expensive indicator
 * (`hba1c`) can cost more than a cheap one (`ldl_c`), and an endpoint can
 * carry its own base price.
 *
 * Configuration is a single env var, PRICING_TIERS, using a compact DSL that
 * is easy to write in .env / docker-compose (no JSON quoting):
 *
 *   PRICING_TIERS="default=0.01,indicator:hba1c=0.05,indicator:ldl_c=0.03,endpoint:/v1/query=0.02"
 *
 * Rules:
 *   - `default=<usd>`            fallback price (overrides PRICE_USD)
 *   - `indicator:<name>=<usd>`   matched against the request `indicator`
 *                                (JSON body field first, then ?indicator=)
 *   - `endpoint:<path>=<usd>`    matched against the request path
 *
 * Precedence (most specific first):
 *   indicator rule  ->  endpoint rule  ->  default
 *
 * Indicator names are matched case-insensitively. All prices are USD and are
 * converted to asset base units with the configured ASSET_DECIMALS.
 *
 * This module is intentionally free of imports from config.ts so that
 * config.ts can parse the tiers at load time without a circular dependency.
 */

export interface PricingTiers {
  /** Fallback price in USD when no endpoint / indicator rule matches. */
  defaultUsd: number;
  /** indicator name (lowercase) -> price in USD */
  indicators: Record<string, number>;
  /** endpoint path (e.g. "/v1/query") -> price in USD */
  endpoints: Record<string, number>;
}

export interface PriceContext {
  /** Request path, e.g. "/v1/query". */
  endpoint?: string;
  /** Indicator from the JSON body or query string, e.g. "hba1c". */
  indicator?: string;
}

export type PriceTier = "indicator" | "endpoint" | "default";

export interface PriceQuote {
  priceUsd: number;
  priceBaseUnits: bigint;
  tier: PriceTier;
  endpoint?: string;
  /** Normalised (lowercase) indicator, when one was supplied. */
  indicator?: string;
}

export const DEFAULT_DESCRIPTION =
  "Per-call access to the Jiuku medical data query service via x402";

/** Convert a positive USD amount to asset base units (e.g. 0.05 -> 50000n at 6 decimals). */
export function usdToBaseUnits(usd: number, decimals: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) {
    throw new Error(`Invalid price: ${usd} (must be a positive number of USD)`);
  }
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new Error(`Invalid asset decimals: ${decimals}`);
  }
  return BigInt(Math.round(usd * 10 ** decimals));
}

/**
 * Parse the PRICING_TIERS env string. Missing/blank input yields a single
 * default tier equal to `defaultUsd`. Invalid entries throw so the gateway
 * fails fast at boot instead of silently charging the wrong price.
 */
export function parsePricingTiers(
  raw: string | undefined,
  defaultUsd: number,
): PricingTiers {
  const tiers: PricingTiers = {
    defaultUsd,
    indicators: {},
    endpoints: {},
  };
  if (!raw || !raw.trim()) {
    return tiers;
  }

  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    const eq = trimmed.indexOf("=");
    if (eq <= 0 || eq === trimmed.length - 1) {
      throw new Error(
        `Invalid PRICING_TIERS entry "${trimmed}" (expected key=priceUsd)`,
      );
    }
    const key = trimmed.slice(0, eq).trim();
    const priceRaw = trimmed.slice(eq + 1).trim();
    const price = Number(priceRaw);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(
        `Invalid price in PRICING_TIERS entry "${trimmed}" (must be a positive number of USD)`,
      );
    }

    if (key.toLowerCase() === "default") {
      tiers.defaultUsd = price;
      continue;
    }

    const colon = key.indexOf(":");
    if (colon <= 0 || colon === key.length - 1) {
      throw new Error(
        `Invalid PRICING_TIERS key "${key}" (use default, indicator:<name>, endpoint:<path>)`,
      );
    }
    const kind = key.slice(0, colon).trim().toLowerCase();
    const name = key.slice(colon + 1).trim();

    if (kind === "indicator") {
      tiers.indicators[name.toLowerCase()] = price;
    } else if (kind === "endpoint") {
      const path = name.startsWith("/") ? name : `/${name}`;
      tiers.endpoints[path] = price;
    } else {
      throw new Error(
        `Unknown PRICING_TIERS key "${key}" (use default, indicator:<name>, endpoint:<path>)`,
      );
    }
  }

  return tiers;
}

/** Resolve which tier applies and its USD price. */
export function resolvePrice(
  tiers: PricingTiers,
  ctx: PriceContext,
): { priceUsd: number; tier: PriceTier } {
  const indicator = ctx.indicator?.trim().toLowerCase();
  if (indicator && tiers.indicators[indicator] !== undefined) {
    return { priceUsd: tiers.indicators[indicator], tier: "indicator" };
  }
  if (ctx.endpoint && tiers.endpoints[ctx.endpoint] !== undefined) {
    return { priceUsd: tiers.endpoints[ctx.endpoint], tier: "endpoint" };
  }
  return { priceUsd: tiers.defaultUsd, tier: "default" };
}

/** Resolve the price and express it in asset base units. */
export function quotePrice(
  tiers: PricingTiers,
  decimals: number,
  ctx: PriceContext,
): PriceQuote {
  const { priceUsd, tier } = resolvePrice(tiers, ctx);
  const indicator = ctx.indicator?.trim().toLowerCase() || undefined;
  return {
    priceUsd,
    priceBaseUnits: usdToBaseUnits(priceUsd, decimals),
    tier,
    endpoint: ctx.endpoint,
    indicator,
  };
}

/**
 * Pull the `indicator` out of a request: JSON body field first, then the
 * `?indicator=` query parameter. Anything unparseable is ignored so a
 * malformed body still gets a normal 402 challenge on the default tier.
 */
export function extractIndicator(
  queryValue: string | undefined,
  rawBody: ArrayBuffer | Uint8Array | undefined,
): string | undefined {
  if (rawBody && rawBody.byteLength > 0) {
    try {
      const parsed = JSON.parse(
        new TextDecoder().decode(rawBody),
      ) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const indicator = (parsed as { indicator?: unknown }).indicator;
        if (typeof indicator === "string" && indicator.trim()) {
          return indicator.trim();
        }
      }
    } catch {
      // Not JSON - fall back to the query string.
    }
  }
  if (queryValue && queryValue.trim()) {
    return queryValue.trim();
  }
  return undefined;
}

/** Human-readable description for the 402 challenge, naming the matched tier. */
export function describeQuote(quote: PriceQuote): string {
  if (quote.tier === "indicator") {
    return `${DEFAULT_DESCRIPTION} (indicator "${quote.indicator}" tier)`;
  }
  if (quote.tier === "endpoint") {
    return `${DEFAULT_DESCRIPTION} (endpoint ${quote.endpoint} tier)`;
  }
  return DEFAULT_DESCRIPTION;
}

/** Machine-readable price list for GET /v1/pricing. */
export function pricingTable(tiers: PricingTiers, decimals: number) {
  const toEntry = (usd: number) => ({
    priceUsd: usd,
    priceBaseUnits: usdToBaseUnits(usd, decimals).toString(),
  });
  return {
    default: toEntry(tiers.defaultUsd),
    endpoints: Object.fromEntries(
      Object.entries(tiers.endpoints).map(([path, usd]) => [path, toEntry(usd)]),
    ),
    indicators: Object.fromEntries(
      Object.entries(tiers.indicators).map(([name, usd]) => [name, toEntry(usd)]),
    ),
    precedence: ["indicator", "endpoint", "default"] as PriceTier[],
  };
}
