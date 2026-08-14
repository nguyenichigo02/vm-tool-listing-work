import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ActualCostMetricCardView } from "./ActualCostMetricCard";

const emptyModel = {
  metric: {
    current: null,
    previous: null,
    absoluteChange: null,
    percentChange: null,
    direction: "none" as const,
    complete: false,
  },
  points: [],
  showTrend: false,
  statusText: "Actual cost unavailable",
};

describe("ActualCostMetricCardView", () => {
  it("renders partial READY cost and coverage without a trend", () => {
    const markup = renderToStaticMarkup(
      <ActualCostMetricCardView
        comparisonLabel="vs Aug 12, 2026"
        loading={false}
        model={{
          metric: {
            current: 430.25,
            previous: null,
            absoluteChange: null,
            percentChange: null,
            direction: "none",
            complete: false,
          },
          points: [],
          showTrend: false,
          statusText: "20/27 costs ready",
        }}
      />,
    );

    expect(markup).toContain("Actual Cost");
    expect(markup).toContain("$430");
    expect(markup).toContain("20/27 costs ready");
    expect(markup).not.toContain("increase");
    expect(markup).not.toContain("decrease");
  });

  it("renders a labeled skeleton while loading", () => {
    const markup = renderToStaticMarkup(<ActualCostMetricCardView loading model={emptyModel} />);

    expect(markup).toContain("Actual Cost");
    expect(markup).toContain("analytics-stat-card");
  });

  it("renders an unmapped shop without exposing a cost amount", () => {
    const markup = renderToStaticMarkup(
      <ActualCostMetricCardView
        loading={false}
        model={{ ...emptyModel, statusText: "Store not linked" }}
      />,
    );

    expect(markup).toContain("Actual Cost");
    expect(markup).toContain("Store not linked");
    expect(markup).toContain("—");
  });

  it("renders a complete lower-is-better comparison", () => {
    const markup = renderToStaticMarkup(
      <ActualCostMetricCardView
        comparisonLabel="vs Aug 12, 2026"
        loading={false}
        model={{
          metric: {
            current: 400,
            previous: 500,
            absoluteChange: -100,
            percentChange: -20,
            direction: "down",
            complete: true,
          },
          points: [
            { date: "2026-08-13", current: 400, previous: null },
            { date: "2026-08-14", current: 400, previous: null },
          ],
          showTrend: true,
        }}
      />,
    );

    expect(markup).toContain("20.0% decrease");
    expect(markup).toContain("vs Aug 12, 2026");
    expect(markup).toContain("Favorable");
  });
});
