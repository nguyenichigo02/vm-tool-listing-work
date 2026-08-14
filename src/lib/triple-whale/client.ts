import {
  parseTripleWhaleRateLimitHeaders,
  type TripleWhaleRateLimitMetadata,
  type TripleWhaleRequestGate,
} from "./request-gate";
import { TRIPLE_WHALE_FULL_DAY_HOUR } from "./timezone";
import type { TWDailyRecord, TWMetric, TWSummaryResponse } from "./types";

const TW_API_BASE = "https://api.triplewhale.com/api/v2";

function toNumber(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function eachDay(startDate: string, endDate: string): string[] {
  const days: string[] = [];
  const date = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  while (date <= end) {
    days.push(date.toISOString().slice(0, 10));
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return days;
}

function chartPointValue(point: unknown): number | null {
  if (point && typeof point === "object" && "y" in point) {
    return toNumber(point.y);
  }
  return null;
}

function chartValue(metric: TWMetric | undefined, index: number, dayCount: number): number {
  const chart = Array.isArray(metric?.charts?.current) ? metric.charts.current : [];
  if (dayCount === 1 && chart.length > 1) {
    const points = chart.map(chartPointValue).filter((value): value is number => value !== null);
    if (points.length > 0) return points.reduce((total, value) => total + value, 0);
  }
  const point = chartPointValue(chart[index]);
  if (point !== null) return point;
  return index === 0 ? toNumber(metric?.values?.current) : 0;
}

function aggregateValue(metric: TWMetric | undefined): number | null {
  const current = metric?.values?.current;
  return current == null ? null : toNumber(current);
}

/** Convert TW metrics response into daily records using chart points. */
function metricsToRecords(
  metrics: TWMetric[],
  startDate: string,
  endDate: string,
): TWDailyRecord[] {
  const byMetric: Record<string, TWMetric> = Object.fromEntries(
    metrics.flatMap((metric) => [
      [metric.metricId, metric],
      [metric.id, metric],
    ]),
  );
  const days = eachDay(startDate, endDate);
  return days.map((date, index) => {
    const orderRevenue = chartValue(byMetric.totalSales ?? byMetric.sales, index, days.length);
    const netProfitMetric = byMetric.totalNetProfit;
    const netProfit =
      days.length === 1
        ? (aggregateValue(netProfitMetric) ?? chartValue(netProfitMetric, index, days.length))
        : chartValue(netProfitMetric, index, days.length);
    const orders = Math.round(
      chartValue(byMetric.totalOrders ?? byMetric.orders, index, days.length),
    );
    const paymentGateways = chartValue(
      byMetric.totalPaymentGatewayCosts ?? byMetric.paymentGateways,
      index,
      days.length,
    );
    const shipping = chartValue(
      byMetric.totalShippingCosts ?? byMetric.shipping,
      index,
      days.length,
    );
    const blendedAdSpend = chartValue(byMetric.blendedAds ?? byMetric.adsSpend, index, days.length);
    const cogs = chartValue(byMetric.totalProductCosts ?? byMetric.cogs, index, days.length);
    const totalCost = cogs + shipping;

    return {
      date,
      orderRevenue,
      netProfit,
      netMargin: orderRevenue > 0 ? netProfit / orderRevenue : 0,
      orders,
      paymentGateways,
      shipping,
      blendedAdSpend,
      cogs,
      totalCost,
    };
  });
}

function normalizeRecord(raw: Record<string, unknown>): TWDailyRecord {
  const get = (camel: string, snake: string) => toNumber(raw[camel] ?? raw[snake]);
  const shipping = get("shipping", "shipping");
  const cogs = get("cogs", "cogs");

  return {
    date: String(raw.date ?? raw.reportDate ?? raw.report_date ?? ""),
    orderRevenue: get("orderRevenue", "order_revenue"),
    netProfit: get("netProfit", "net_profit"),
    netMargin: get("netMargin", "net_margin"),
    orders: Math.round(get("orders", "orders")),
    paymentGateways: get("paymentGateways", "payment_gateways"),
    shipping,
    blendedAdSpend: get("blendedAdSpend", "blended_ad_spend"),
    cogs,
    totalCost: cogs + shipping,
  };
}

export async function fetchSummaryData(opts: {
  apiKey: string;
  shopDomain: string;
  startDate: string;
  endDate: string;
  todayHour?: number;
  timezone?: string;
  requestGate?: Pick<TripleWhaleRequestGate, "beforeRequest" | "afterRateLimit">;
}): Promise<TWDailyRecord[]> {
  await opts.requestGate?.beforeRequest();
  const res = await fetch(`${TW_API_BASE}/summary-page/get-data`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": opts.apiKey,
    },
    body: JSON.stringify({
      shopDomain: opts.shopDomain,
      period: {
        start: opts.startDate,
        end: opts.endDate,
      },
      todayHour: opts.todayHour ?? TRIPLE_WHALE_FULL_DAY_HOUR,
    }),
  });
  const rateLimit = parseTripleWhaleRateLimitHeaders(res.headers);

  if (res.status === 401 || res.status === 403) {
    throw new TWAuthError("Invalid API key");
  }
  if (res.status === 429) {
    const error = new TWRateLimitError({
      ...rateLimit,
      shopDomain: opts.shopDomain,
      range: { from: opts.startDate, to: opts.endDate },
    });
    try {
      await opts.requestGate?.afterRateLimit(rateLimit);
    } catch (gateError) {
      console.warn("[TripleWhaleClient] Failed to persist rate-limit cooldown:", {
        shopDomain: opts.shopDomain,
        error: gateError instanceof Error ? gateError.message : String(gateError),
      });
    }
    throw error;
  }
  if (!res.ok) {
    throw new Error(`Triple Whale API error: ${res.status} ${res.statusText}`);
  }

  const json = (await res.json()) as TWSummaryResponse | TWDailyRecord[];

  // New response format: { metrics: [...] }
  if (!Array.isArray(json) && "metrics" in json && Array.isArray(json.metrics)) {
    return metricsToRecords(json.metrics, opts.startDate, opts.endDate);
  }

  // Legacy fallback: array of daily records
  const rawRecords: unknown[] = Array.isArray(json) ? json : [];
  return rawRecords.map((record) => normalizeRecord(record as Record<string, unknown>));
}

export class TWAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TWAuthError";
  }
}

export class TWRateLimitError extends Error {
  public readonly retryAfterMs: number | null;
  public readonly policy: string | null;
  public readonly limit: string | null;
  public readonly shopDomain: string;
  public readonly range: { from: string; to: string };

  constructor(
    metadata: TripleWhaleRateLimitMetadata & {
      shopDomain: string;
      range: { from: string; to: string };
    },
  ) {
    super("Rate limited by Triple Whale");
    this.name = "TWRateLimitError";
    this.retryAfterMs = metadata.retryAfterMs;
    this.policy = metadata.policy;
    this.limit = metadata.limit;
    this.shopDomain = metadata.shopDomain;
    this.range = metadata.range;
  }
}
