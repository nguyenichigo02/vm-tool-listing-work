"use client";

import { useEffect, useState } from "react";
import {
  type ActualCostCardModel,
  actualCostRequestUrl,
  buildActualCostCardModel,
} from "@/lib/analytics/actual-cost-card";
import type { DashboardOrderAnalytics } from "@/lib/analytics/dashboard-orders";
import type { DateRange } from "@/lib/triple-whale/date-ranges";

import AnalyticsStatCard from "./AnalyticsStatCard";

interface ActualCostApiResponse {
  shopMapped: boolean;
  stats: DashboardOrderAnalytics;
  error?: string;
}

interface ActualCostViewState {
  loading: boolean;
  model: ActualCostCardModel;
}

const EMPTY_MODEL: ActualCostCardModel = {
  metric: {
    current: null,
    previous: null,
    absoluteChange: null,
    percentChange: null,
    direction: "none",
    complete: false,
  },
  points: [],
  showTrend: false,
  statusText: "Actual cost unavailable",
};

async function fetchActualCost(url: string, signal: AbortSignal): Promise<ActualCostApiResponse> {
  const response = await fetch(url, { signal });
  const body = (await response.json()) as Partial<ActualCostApiResponse>;
  if (!response.ok) {
    throw new Error(body.error ?? "Unable to load actual cost");
  }
  if (!body.stats || typeof body.shopMapped !== "boolean") {
    throw new Error("Invalid actual cost response");
  }
  return {
    shopMapped: body.shopMapped,
    stats: body.stats,
  };
}

export function ActualCostMetricCardView({
  comparisonLabel,
  loading,
  model,
}: {
  comparisonLabel?: string;
  loading: boolean;
  model: ActualCostCardModel;
}) {
  if (loading) {
    return (
      <article className="card animate-pulse analytics-stat-card" aria-label="Actual Cost">
        <span className="sr-only">Actual Cost</span>
        <div
          style={{
            background: "var(--bg-secondary)",
            borderRadius: 6,
            height: 10,
            width: "42%",
          }}
        />
        <div
          style={{
            background: "var(--bg-secondary)",
            borderRadius: 8,
            height: 30,
            marginTop: 18,
            width: "65%",
          }}
        />
      </article>
    );
  }

  return (
    <AnalyticsStatCard
      comparisonLabel={model.showTrend ? comparisonLabel : undefined}
      currency
      label="Actual Cost"
      metric={model.metric}
      metricKey="actualCost"
      points={model.points}
      showTrend={model.showTrend}
      statusText={model.statusText}
    />
  );
}

export default function ActualCostMetricCard({
  comparisonLabel,
  comparisonRange,
  currentRange,
  selectedShopId,
}: {
  comparisonLabel?: string;
  comparisonRange: DateRange | null;
  currentRange: DateRange;
  selectedShopId: string;
}) {
  const [state, setState] = useState<ActualCostViewState>({
    loading: true,
    model: EMPTY_MODEL,
  });

  const currentFrom = currentRange.from;
  const currentTo = currentRange.to;
  const comparisonFrom = comparisonRange?.from ?? null;
  const comparisonTo = comparisonRange?.to ?? null;

  useEffect(() => {
    const controller = new AbortController();
    const currentUrl = actualCostRequestUrl({ from: currentFrom, to: currentTo }, selectedShopId);
    const comparisonUrl =
      comparisonFrom && comparisonTo
        ? actualCostRequestUrl({ from: comparisonFrom, to: comparisonTo }, selectedShopId)
        : null;

    setState((previous) => ({ ...previous, loading: true }));

    const currentRequest = fetchActualCost(currentUrl, controller.signal);
    const comparisonRequest = comparisonUrl
      ? fetchActualCost(comparisonUrl, controller.signal)
      : Promise.resolve(null);

    void Promise.allSettled([currentRequest, comparisonRequest]).then(
      ([currentResult, comparisonResult]) => {
        if (controller.signal.aborted) return;

        if (currentResult.status === "rejected") {
          setState({ loading: false, model: EMPTY_MODEL });
          return;
        }

        const comparisonRequested = comparisonFrom !== null && comparisonTo !== null;
        const comparisonError = comparisonRequested && comparisonResult.status === "rejected";
        const comparison = comparisonResult.status === "fulfilled" ? comparisonResult.value : null;

        setState({
          loading: false,
          model: buildActualCostCardModel({
            comparison: comparison?.stats ?? null,
            comparisonError,
            comparisonRequested,
            current: currentResult.value.stats,
            shopMapped: currentResult.value.shopMapped,
          }),
        });
      },
    );

    return () => controller.abort();
  }, [comparisonFrom, comparisonTo, currentFrom, currentTo, selectedShopId]);

  return (
    <ActualCostMetricCardView
      comparisonLabel={comparisonLabel}
      loading={state.loading}
      model={state.model}
    />
  );
}
