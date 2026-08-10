import { SalesTargetPeriodType, SalesTargetScope } from "@prisma/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { SalesTargetProgressResponse } from "@/lib/analytics/sales-target-progress";

import { SalesTargetPanel, SalesTargetPeriodPicker } from "./SalesTargetCard";

function data(input: Partial<SalesTargetProgressResponse> = {}): SalesTargetProgressResponse {
  return {
    scope: { type: SalesTargetScope.WORKSPACE, shopId: null, storeId: null, label: "All shops" },
    period: {
      type: SalesTargetPeriodType.MONTH,
      key: "2026-08",
      label: "Aug 2026",
      start: "2026-08-01",
      end: "2026-08-31",
      status: "in_progress",
      daysLeft: 24,
    },
    current: {
      amount: "32100.00",
      currencyCode: "USD",
      partial: false,
      loadedStores: 2,
      totalStores: 2,
      stores: [],
    },
    target: { id: "target-1", amount: "240000.00", currencyCode: "USD" },
    progress: { percentage: 13.38, visualPercentage: 13.38 },
    ...input,
  };
}

const panelProps = {
  periodType: SalesTargetPeriodType.MONTH,
  period: "2026-08",
  timezone: "UTC",
  onPeriodTypeChange: () => undefined,
  onPeriodChange: () => undefined,
  onRetry: () => undefined,
  onTargetAction: () => undefined,
};

describe("SalesTargetPanel", () => {
  it("shows a clear Set target state without an empty gauge", () => {
    const markup = renderToStaticMarkup(
      <SalesTargetPanel {...panelProps} data={data({ target: null, progress: null })} />,
    );

    expect(markup).toContain("Aug total sales");
    expect(markup).toContain("Current");
    expect(markup).toContain("$32,100.00");
    expect(markup).toContain("Set target");
    expect(markup).toContain("Set a target for Aug 2026");
    expect(markup).not.toContain('role="img"');
    expect(markup).not.toContain("0%");
  });

  it("renders the configured gauge with exact supporting values", () => {
    const markup = renderToStaticMarkup(
      <SalesTargetPanel
        {...panelProps}
        data={data({ progress: { percentage: 126.4, visualPercentage: 100 } })}
      />,
    );

    expect(markup).toContain('role="img"');
    expect(markup).toContain("126.4%");
    expect(markup).toContain("Current");
    expect(markup).toContain("Target");
    expect(markup).toContain("$240,000.00");
    expect(markup).toContain("Time period");
    expect(markup).toContain("Aug 1, 2026 – Aug 31, 2026");
    expect(markup).toContain("Days left");
    expect(markup).toContain("24");
    expect(markup).toContain("Edit target");
  });

  it("communicates partial and unavailable Shopify states without fake zero sales", () => {
    const markup = renderToStaticMarkup(
      <SalesTargetPanel
        {...panelProps}
        data={data({
          current: {
            amount: null,
            currencyCode: null,
            partial: true,
            loadedStores: 1,
            totalStores: 2,
            stores: [
              {
                storeId: "store-b",
                storeName: "Store B",
                shopId: "shop-b",
                status: "missing_scope",
                message: "Shopify read_reports scope is required",
              },
            ],
            issue: {
              code: "unavailable",
              message: "Shopify Total Sales is unavailable for the selected stores",
            },
          },
          target: null,
          progress: null,
        })}
      />,
    );

    expect(markup).toContain("Shopify Total Sales unavailable");
    expect(markup).toContain("Shopify read_reports scope is required");
    expect(markup).not.toContain("$0");
  });

  it("shows completed and upcoming period status text", () => {
    const completed = renderToStaticMarkup(
      <SalesTargetPanel
        {...panelProps}
        data={data({ period: { ...data().period, status: "completed", daysLeft: 0 } })}
      />,
    );
    const upcoming = renderToStaticMarkup(
      <SalesTargetPanel
        {...panelProps}
        data={data({ period: { ...data().period, status: "upcoming", daysLeft: null } })}
      />,
    );

    expect(completed).toContain("Completed");
    expect(completed).not.toContain("Days left");
    expect(upcoming).toContain("Upcoming");
    expect(upcoming).not.toContain("Days left");
  });

  it("uses the dashboard-owned period picker instead of native browser controls", () => {
    const monthMarkup = renderToStaticMarkup(
      <SalesTargetPeriodPicker
        onChange={() => undefined}
        period="2026-08"
        periodType={SalesTargetPeriodType.MONTH}
        timezone="UTC"
      />,
    );
    const quarterMarkup = renderToStaticMarkup(
      <SalesTargetPeriodPicker
        onChange={() => undefined}
        period="2026-Q3"
        periodType={SalesTargetPeriodType.QUARTER}
        timezone="UTC"
      />,
    );

    expect(monthMarkup).toContain("August 2026");
    expect(quarterMarkup).toContain("Q3 2026");
    expect(monthMarkup).toContain('aria-haspopup="dialog"');
    expect(monthMarkup).not.toContain('type="month"');
    expect(quarterMarkup).not.toContain("<select");
  });
});
