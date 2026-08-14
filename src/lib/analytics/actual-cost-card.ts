import type {
  DashboardOrderAnalytics,
  DashboardOrderDailyPoint,
} from "@/lib/analytics/dashboard-orders";
import type { MetricSummary } from "@/lib/triple-whale/analytics";
import type { DateRange } from "@/lib/triple-whale/date-ranges";

export interface ActualCostCardPoint {
  date: string;
  current: number;
  previous: null;
}

export interface ActualCostCardModel {
  metric: MetricSummary;
  points: ActualCostCardPoint[];
  showTrend: boolean;
  statusText?: string;
}

export interface BuildActualCostCardModelInput {
  current: DashboardOrderAnalytics;
  comparison: DashboardOrderAnalytics | null;
  comparisonRequested: boolean;
  comparisonError: boolean;
  shopMapped: boolean;
}

export function actualCostRequestUrl(range: DateRange, selectedShopId: string): string {
  const params = new URLSearchParams({ from: range.from, to: range.to });
  if (selectedShopId) params.set("shopId", selectedShopId);
  return `/api/dashboard/order-analytics?${params.toString()}`;
}

function isComplete(stats: DashboardOrderAnalytics): boolean {
  return stats.pendingCostOrderCount === 0 && stats.actualCostOrderCount === stats.orderCount;
}

function amount(stats: DashboardOrderAnalytics): number | null {
  if (stats.orderCount === 0) return 0;
  return stats.actualCostOrderCount > 0 ? stats.actualTotalCost : null;
}

function dailyPoints(daily: DashboardOrderDailyPoint[]): ActualCostCardPoint[] {
  return daily.map((point) => ({
    date: point.date,
    current: point.actualTotalCost ?? 0,
    previous: null,
  }));
}

function nonComparableMetric(current: number | null, complete: boolean): MetricSummary {
  return {
    current,
    previous: null,
    absoluteChange: null,
    percentChange: null,
    direction: "none",
    complete,
  };
}

function modelForCurrent(
  current: DashboardOrderAnalytics,
  statusText?: string,
): ActualCostCardModel {
  const currentComplete = isComplete(current);
  return {
    metric: nonComparableMetric(amount(current), currentComplete),
    points: [],
    showTrend: false,
    statusText,
  };
}

export function buildActualCostCardModel(
  input: BuildActualCostCardModelInput,
): ActualCostCardModel {
  if (!input.shopMapped) {
    return {
      metric: nonComparableMetric(null, false),
      points: [],
      showTrend: false,
      statusText: "Store not linked",
    };
  }

  if (input.current.orderCount === 0) {
    return modelForCurrent(input.current, "No orders");
  }

  const currentComplete = isComplete(input.current);
  if (!currentComplete) {
    return modelForCurrent(
      input.current,
      `${input.current.actualCostOrderCount}/${input.current.orderCount} costs ready`,
    );
  }

  if (!input.comparisonRequested) {
    return modelForCurrent(input.current);
  }

  if (input.comparisonError) {
    return modelForCurrent(input.current, "Comparison unavailable");
  }

  if (!input.comparison || !isComplete(input.comparison)) {
    return modelForCurrent(input.current, "Comparison costs pending");
  }

  const currentAmount = amount(input.current);
  const previousAmount = amount(input.comparison);
  if (currentAmount === null || previousAmount === null) {
    return modelForCurrent(input.current, "Comparison unavailable");
  }

  const absoluteChange = currentAmount - previousAmount;
  const percentChange =
    previousAmount === 0 ? null : (absoluteChange / Math.abs(previousAmount)) * 100;
  const direction = absoluteChange > 0 ? "up" : absoluteChange < 0 ? "down" : "flat";

  return {
    metric: {
      current: currentAmount,
      previous: previousAmount,
      absoluteChange,
      percentChange,
      direction,
      complete: true,
    },
    points: dailyPoints(input.current.daily),
    showTrend: true,
    statusText: undefined,
  };
}
