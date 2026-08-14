import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchSummaryData, TWRateLimitError } from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
});

function metric(metricId: string, current: number, chartValues: number[]) {
  return {
    id: metricId,
    title: metricId,
    metricId,
    services: [],
    type: "currency",
    delta: 0,
    values: { current, previous: 0 },
    charts: {
      current: chartValues.map((y, x) => ({ x, y })),
      previous: [],
    },
  };
}

describe("Triple Whale summary client", () => {
  it("posts the selected start and end date", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ metrics: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await fetchSummaryData({
      apiKey: "secret",
      shopDomain: "a.myshopify.com",
      startDate: "2026-07-01",
      endDate: "2026-07-31",
      todayHour: 9,
    });

    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      shopDomain: "a.myshopify.com",
      period: { start: "2026-07-01", end: "2026-07-31" },
      todayHour: 9,
    });
  });

  it("uses the full-day todayHour when none is provided", async () => {
    const requests: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      requests.push(init);
      return new Response(JSON.stringify({ metrics: [] }), { status: 200 });
    });

    await fetchSummaryData({
      apiKey: "secret",
      shopDomain: "a.myshopify.com",
      startDate: "2026-07-01",
      endDate: "2026-07-01",
    });

    expect(JSON.parse(String(requests[0]?.body))).toMatchObject({ todayHour: 25 });
  });

  it("uses Profile aggregate profit and COGS plus Shipping for one day", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            metrics: [
              metric("totalSales", 1710.46, [84.07, 130.86, 1495.53]),
              metric("totalNetProfit", 608, [210, 240, 274.27]),
              metric("totalOrders", 27, [5, 10, 12]),
              metric("totalPaymentGatewayCosts", 35.59, [10, 10, 15.59]),
              metric("totalShippingCosts", 185.13, [60, 60, 65.13]),
              metric("blendedAds", 331.19, [100, 100, 131.19]),
              metric("totalProductCosts", 545.77, [180, 180, 185.77]),
            ],
          }),
          { status: 200 },
        ),
    );

    await expect(
      fetchSummaryData({
        apiKey: "secret",
        shopDomain: "mc.myshopify.com",
        startDate: "2026-08-13",
        endDate: "2026-08-13",
        todayHour: 25,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        date: "2026-08-13",
        orderRevenue: 1710.46,
        netProfit: 608,
        netMargin: 608 / 1710.46,
        orders: 27,
        cogs: 545.77,
        shipping: 185.13,
        totalCost: 730.9,
      }),
    ]);
  });

  it("uses daily chart points and COGS plus Shipping for a multi-day response", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            metrics: [
              metric("totalSales", 300, [100, 200]),
              metric("totalNetProfit", 999, [40, 60]),
              metric("totalOrders", 3, [1, 2]),
              metric("totalPaymentGatewayCosts", 11, [5, 6]),
              metric("totalShippingCosts", 25, [10, 15]),
              metric("blendedAds", 45, [20, 25]),
              metric("totalProductCosts", 50, [20, 30]),
            ],
          }),
          { status: 200 },
        ),
    );

    const records = await fetchSummaryData({
      apiKey: "secret",
      shopDomain: "mc.myshopify.com",
      startDate: "2026-08-10",
      endDate: "2026-08-11",
      todayHour: 25,
    });

    expect(records).toEqual([
      expect.objectContaining({ date: "2026-08-10", netProfit: 40, totalCost: 30 }),
      expect.objectContaining({ date: "2026-08-11", netProfit: 60, totalCost: 45 }),
    ]);
  });

  it("preserves Retry-After and quota headers on a 429", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("rate limited", {
            status: 429,
            headers: {
              "Retry-After": "120",
              "RateLimit-Policy": "100;w=60",
              RateLimit: "limit=100, remaining=0, reset=120",
            },
          }),
      ),
    );

    const error = await fetchSummaryData({
      apiKey: "secret",
      shopDomain: "a.myshopify.com",
      startDate: "2026-07-01",
      endDate: "2026-07-31",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TWRateLimitError);
    expect(error).toMatchObject({
      retryAfterMs: 120_000,
      policy: "100;w=60",
      limit: "limit=100, remaining=0, reset=120",
      shopDomain: "a.myshopify.com",
      range: { from: "2026-07-01", to: "2026-07-31" },
    });
    expect(String(error)).not.toContain("secret");
  });
});
