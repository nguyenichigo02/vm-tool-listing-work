# Dashboard Actual Cost KPI Design

**Date:** 2026-08-14
**Status:** Approved for planning

## Goal

Add an `Actual Cost` card to the primary dashboard KPI grid so users can compare Triple Whale `Expected Cost` with fulfillment costs actually reported by InkHub/Auto Fulfill.

## Confirmed Product Decisions

- Keep the existing Triple Whale KPI label `Expected Cost` unchanged.
- Insert `Actual Cost` immediately after `Expected Cost` and before `Net Profit`.
- `Actual Cost` is a separate InkHub metric. It must never replace, blend with, or be persisted into Triple Whale `totalCost`.
- Show the sum of READY actual costs even when some orders are still pending.
- When coverage is partial, show `N/M costs ready` and suppress the comparison percentage and sparkline.
- Show a comparison trend only when both current and comparison periods have complete actual-cost coverage.
- The existing Triple Whale `Sync All` action does not sync InkHub and must not claim that it refreshes Actual Cost.

## KPI Order and Layout

The primary KPI grid contains eight cards in this order:

1. Order Revenue
2. Ads
3. Expected Cost
4. Actual Cost
5. Net Profit
6. Orders
7. Designs
8. Active Listings

The existing `.dashboard-kpi-grid` auto-fit layout remains in use. The new card uses the same dimensions, typography, responsive wrapping, loading treatment, and currency formatting as the other KPI cards. No fixed eight-column layout or horizontal scrolling is introduced.

## Data Definition

`Actual Cost` comes only from internal `Order` rows synchronized from InkHub:

```text
current actual cost = SUM(orders.actual_total_cost)
where actual_cost_status = READY
and order date is inside the selected dashboard range
and order belongs to the selected mapped store scope
```

The stored total may include:

- fulfillment cost;
- shipping cost;
- tax cost;
- other provider cost.

The card reuses `getDashboardOrderAnalytics` and `/api/dashboard/order-analytics`; no new table, migration, InkHub request, or worker behavior is needed.

## Filter and Comparison Semantics

The card follows the dashboard's selected date range, comparison range, tenant timezone, and Triple Whale shop selector.

- Current data calls `/api/dashboard/order-analytics` with the dashboard `from`, `to`, and optional `shopId`.
- When `comparisonRange` is non-null, comparison data calls the same endpoint with `comparisonRange.from`, `comparisonRange.to`, and the same optional `shopId`.
- When comparison mode is `none`, the component makes only the current request and hides comparison text, percentage, and sparkline.
- Current and optional comparison calls run in parallel under one `AbortController` and are aborted together when filters change or the component unmounts.
- The API continues resolving a selected Triple Whale credential to an internal Store by tenant-scoped Shopify domain.
- `All shops` uses the existing tenant-wide order-analytics behavior.
- A selected shop without an internal Store mapping renders `—` and `Store not linked`.

The card does not add `timezone` to the query because the route already resolves the authoritative tenant Triple Whale timezone server-side.

## Coverage and Display States

The current-period API response already provides:

```ts
{
  orderCount: number;
  actualTotalCost: number | null;
  actualCostOrderCount: number;
  pendingCostOrderCount: number;
}
```

The card derives states as follows:

| State | Value | Supporting text | Trend |
|---|---:|---|---|
| No orders | `$0` | `No orders` | Hidden |
| Orders, zero READY costs | `—` | `0/M costs ready` | Hidden |
| Partial coverage | Sum of READY costs | `N/M costs ready` | Hidden |
| Current complete, comparison incomplete | Current complete sum | `Comparison costs pending` | Hidden |
| Both periods complete | Current complete sum | Normal percentage and comparison label | Shown |
| Shop not mapped | `—` | `Store not linked` | Hidden |
| Request failed | `—` | `Actual cost unavailable` | Hidden; other KPI cards remain usable |

Coverage denominator is `orderCount`. The numerator is `actualCostOrderCount`. Pending costs are never silently treated as zero.

## Metric and Trend Semantics

When both periods are complete, build the same `MetricSummary` contract used by `AnalyticsStatCard`:

```ts
{
  current: current.actualTotalCost,
  previous: comparison.actualTotalCost,
  absoluteChange: current.actualTotalCost - comparison.actualTotalCost,
  percentChange,
  direction,
  complete: true,
}
```

`Actual Cost` is lower-is-better, like Ads and Expected Cost. An increase is unfavorable and a decrease is favorable.

The sparkline uses current-period `daily[].actualTotalCost` only when every current-period order has READY cost coverage. If any current order is pending, the card hides the sparkline together with the percentage.

## Component Boundaries

Create `ActualCostMetricCard.tsx` as a focused client component responsible for:

- fetching current and comparison order analytics;
- converting responses into card state and `MetricSummary`;
- displaying READY/PENDING coverage;
- isolating loading and request errors from Triple Whale analytics.

Keep `TripleWhaleDashboard.tsx` responsible only for placement and filter props. It inserts `ActualCostMetricCard` after the `Expected Cost` card while leaving the five Triple Whale metrics and two workspace metrics unchanged.

Extend `AnalyticsStatCard` only as needed to accept `metricKey="actualCost"`. Reuse its existing `statusText` and `showTrend` behavior instead of adding a parallel card design.

## Loading, Errors, and Refresh Behavior

- Initial load renders one Actual Cost skeleton in the correct fourth position and retains an accessible `Actual Cost` label so the loading card is identifiable.
- Filter changes keep other dashboard data independent; the Actual Cost card may show its own loading state.
- Aborted requests do not render errors or stale responses.
- A current-period request failure shows `Actual cost unavailable` only on this card.
- A comparison-only failure keeps the current Actual Cost visible and shows `Comparison unavailable` without a trend.
- Clicking Triple Whale `Sync All` does not trigger InkHub sync and does not change the card's source label or coverage state.
- The card reflects the latest InkHub data available in PostgreSQL when it loads or when dashboard filters change.

## Accessibility

- Card heading is exactly `Actual Cost`.
- Supporting coverage is visible text, not color-only information.
- Trend direction keeps the existing icon, text, favorable/unfavorable screen-reader label, and comparison date label.
- Loading uses an accessible skeleton/output consistent with the current KPI grid.
- Error and unmapped states render readable text rather than a misleading `$0`.

## Testing

- Pure model tests cover no orders, zero READY, partial coverage, complete comparison, comparison pending, and comparison unavailable.
- API regression tests preserve tenant isolation, selected-shop mapping, and timezone behavior.
- Component tests verify card order, partial coverage copy, no false trend during pending coverage, complete lower-is-better trend, loading, error, and unlinked states.
- Dashboard structure tests require eight KPI skeletons and `Expected Cost < Actual Cost < Net Profit`.
- Existing Triple Whale, order-analytics, Sales Target, and workspace KPI tests remain green.

## Out of Scope

- Changing the Expected Cost formula beyond the separate Triple Whale correction plan.
- Combining Expected Cost and Actual Cost into Net Profit.
- Triggering InkHub sync from the Triple Whale `Sync All` button.
- Restoring the complete legacy `Orders by listing` panel.
- Adding a database migration or new cost columns.
