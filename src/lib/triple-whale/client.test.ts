import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchSummaryData, TWRateLimitError } from "./client";

afterEach(() => {
  vi.unstubAllGlobals();
});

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

  it("aggregates hourly chart points for a one-day response", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            metrics: [
              {
                id: "totalSales",
                title: "Total sales",
                metricId: "totalSales",
                services: [],
                type: "currency",
                delta: 0,
                values: { current: 999, previous: 0 },
                charts: { current: [{ y: 10 }, { y: 20 }, { y: 7 }], previous: [] },
              },
              {
                id: "totalNetProfit",
                title: "Net profit",
                metricId: "totalNetProfit",
                services: [],
                type: "currency",
                delta: 0,
                values: { current: 999, previous: 0 },
                charts: { current: [{ y: 4 }, { y: 6 }, { y: 2 }], previous: [] },
              },
              {
                id: "totalOrders",
                title: "Orders",
                metricId: "totalOrders",
                services: [],
                type: "number",
                delta: 0,
                values: { current: 999, previous: 0 },
                charts: { current: [{ y: 1 }, { y: 2 }, { y: 1 }], previous: [] },
              },
              {
                id: "totalPaymentGatewayCosts",
                title: "Payment gateways",
                metricId: "totalPaymentGatewayCosts",
                services: [],
                type: "currency",
                delta: 0,
                values: { current: 999, previous: 0 },
                charts: { current: [{ y: 1 }], previous: [] },
              },
              {
                id: "totalShippingCosts",
                title: "Shipping",
                metricId: "totalShippingCosts",
                services: [],
                type: "currency",
                delta: 0,
                values: { current: 999, previous: 0 },
                charts: { current: [{ y: 2 }], previous: [] },
              },
              {
                id: "blendedAds",
                title: "Ads",
                metricId: "blendedAds",
                services: [],
                type: "currency",
                delta: 0,
                values: { current: 999, previous: 0 },
                charts: { current: [{ y: 3 }], previous: [] },
              },
              {
                id: "totalProductCosts",
                title: "COGS",
                metricId: "totalProductCosts",
                services: [],
                type: "currency",
                delta: 0,
                values: { current: 999, previous: 0 },
                charts: { current: [{ y: 4 }], previous: [] },
              },
            ],
          }),
          { status: 200 },
        ),
    );

    await expect(
      fetchSummaryData({
        apiKey: "secret",
        shopDomain: "a.myshopify.com",
        startDate: "2026-08-11",
        endDate: "2026-08-11",
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        date: "2026-08-11",
        orderRevenue: 37,
        netProfit: 12,
        netMargin: 12 / 37,
        orders: 4,
        paymentGateways: 1,
        shipping: 2,
        blendedAdSpend: 3,
        cogs: 4,
        totalCost: 10,
      }),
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
