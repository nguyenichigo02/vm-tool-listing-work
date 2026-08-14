import { describe, expect, it } from "vitest";

import { actualCostRequestUrl, buildActualCostCardModel } from "./actual-cost-card";

function stats(input: { orderCount: number; ready: number; pending: number; cost: number | null }) {
  return {
    orderCount: input.orderCount,
    actualTotalCost: input.cost,
    actualCostOrderCount: input.ready,
    pendingCostOrderCount: input.pending,
    daily: [
      {
        date: "2026-08-13",
        count: input.orderCount,
        actualTotalCost: input.cost,
        actualCostOrderCount: input.ready,
        pendingCostOrderCount: input.pending,
      },
    ],
  };
}

describe("actualCostRequestUrl", () => {
  it("builds an all-shops request", () => {
    expect(actualCostRequestUrl({ from: "2026-08-13", to: "2026-08-13" }, "")).toBe(
      "/api/dashboard/order-analytics?from=2026-08-13&to=2026-08-13",
    );
  });

  it("adds the selected Triple Whale shop", () => {
    expect(actualCostRequestUrl({ from: "2026-08-13", to: "2026-08-13" }, "mc")).toBe(
      "/api/dashboard/order-analytics?from=2026-08-13&to=2026-08-13&shopId=mc",
    );
  });
});

describe("buildActualCostCardModel", () => {
  it("shows zero for a range with no orders", () => {
    expect(
      buildActualCostCardModel({
        comparison: null,
        comparisonError: false,
        comparisonRequested: false,
        current: stats({ orderCount: 0, ready: 0, pending: 0, cost: null }),
        shopMapped: true,
      }),
    ).toMatchObject({
      metric: { current: 0, direction: "none" },
      showTrend: false,
      statusText: "No orders",
    });
  });

  it("shows the READY sum and coverage while current costs are partial", () => {
    expect(
      buildActualCostCardModel({
        comparison: null,
        comparisonError: false,
        comparisonRequested: true,
        current: stats({ orderCount: 27, ready: 20, pending: 7, cost: 430.25 }),
        shopMapped: true,
      }),
    ).toMatchObject({
      metric: { current: 430.25, direction: "none" },
      showTrend: false,
      statusText: "20/27 costs ready",
    });
  });

  it("shows no amount when orders exist but no costs are READY", () => {
    expect(
      buildActualCostCardModel({
        comparison: null,
        comparisonError: false,
        comparisonRequested: true,
        current: stats({ orderCount: 27, ready: 0, pending: 27, cost: null }),
        shopMapped: true,
      }),
    ).toMatchObject({
      metric: { current: null },
      showTrend: false,
      statusText: "0/27 costs ready",
    });
  });

  it("builds a lower-is-better comparison only when both periods are complete", () => {
    expect(
      buildActualCostCardModel({
        comparison: stats({ orderCount: 20, ready: 20, pending: 0, cost: 500 }),
        comparisonError: false,
        comparisonRequested: true,
        current: stats({ orderCount: 27, ready: 27, pending: 0, cost: 400 }),
        shopMapped: true,
      }),
    ).toMatchObject({
      metric: {
        current: 400,
        previous: 500,
        absoluteChange: -100,
        percentChange: -20,
        direction: "down",
        complete: true,
      },
      showTrend: true,
      statusText: undefined,
    });
  });

  it("suppresses comparison while previous costs are pending", () => {
    expect(
      buildActualCostCardModel({
        comparison: stats({ orderCount: 20, ready: 18, pending: 2, cost: 450 }),
        comparisonError: false,
        comparisonRequested: true,
        current: stats({ orderCount: 27, ready: 27, pending: 0, cost: 400 }),
        shopMapped: true,
      }),
    ).toMatchObject({
      metric: { current: 400, previous: null, direction: "none" },
      showTrend: false,
      statusText: "Comparison costs pending",
    });
  });

  it("shows comparison unavailable when the comparison request fails", () => {
    expect(
      buildActualCostCardModel({
        comparison: null,
        comparisonError: true,
        comparisonRequested: true,
        current: stats({ orderCount: 27, ready: 27, pending: 0, cost: 400 }),
        shopMapped: true,
      }),
    ).toMatchObject({
      metric: { current: 400, previous: null, direction: "none" },
      showTrend: false,
      statusText: "Comparison unavailable",
    });
  });

  it("returns the unlinked state without exposing a cost", () => {
    expect(
      buildActualCostCardModel({
        comparison: null,
        comparisonError: false,
        comparisonRequested: false,
        current: stats({ orderCount: 0, ready: 0, pending: 0, cost: null }),
        shopMapped: false,
      }),
    ).toMatchObject({
      metric: { current: null },
      showTrend: false,
      statusText: "Store not linked",
    });
  });
});
