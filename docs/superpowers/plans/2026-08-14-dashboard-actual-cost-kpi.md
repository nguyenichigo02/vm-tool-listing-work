# Dashboard Actual Cost KPI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an `Actual Cost` KPI immediately after `Expected Cost`, sourced only from READY InkHub/Auto Fulfill order costs and accompanied by honest READY/PENDING coverage.

**Architecture:** Reuse the existing `/api/dashboard/order-analytics` endpoint for the selected current and optional comparison ranges. Keep transformation logic in a pure `actual-cost-card` model, isolate network/loading/error state in `ActualCostMetricCard`, and reuse `AnalyticsStatCard` for the visual presentation. Do not alter Triple Whale persistence, InkHub sync, Prisma schema, or the Triple Whale `Sync All` action.

**Tech Stack:** TypeScript, React 19, Next.js 16 App Router, Prisma 7/PostgreSQL, Vitest

**Spec:** `docs/superpowers/specs/2026-08-14-dashboard-actual-cost-kpi-design.md`

## Global Constraints

- Keep `Expected Cost` unchanged and immediately before `Actual Cost`.
- Place `Actual Cost` immediately before `Net Profit`.
- Actual Cost comes only from `Order.actualTotalCost` rows whose `actualCostStatus` is `READY`.
- Never blend Actual Cost into Triple Whale `totalCost` or Net Profit.
- Partial current coverage shows the READY sum plus `N/M costs ready`; it must not show a percentage or sparkline.
- Comparison trend appears only when current and comparison periods both have complete cost coverage.
- `Actual Cost` is lower-is-better: a decrease is favorable and an increase is unfavorable.
- Comparison mode `none` makes no comparison request and shows no trend.
- A selected Triple Whale shop without an internal Store mapping shows `—` and `Store not linked`.
- Triple Whale `Sync All` does not sync or claim to refresh Actual Cost.
- Use top-level static imports only.
- Do not add dependencies, schema changes, migrations, queue changes, or InkHub provider calls.
- Preserve unrelated dirty-worktree changes and stage only files from this plan during future implementation.
- This planning pass does not authorize code changes, commits, deployment, restart, database writes, or production actions.

---

## File Map

| File | Responsibility |
|---|---|
| `src/lib/analytics/actual-cost-card.ts` | Pure request URL, coverage, metric summary, daily-point, and display-state model |
| `src/lib/analytics/actual-cost-card.test.ts` | Pure behavior tests for complete, partial, empty, failed-comparison, and unlinked states |
| `src/app/(authed)/dashboard/ActualCostMetricCard.tsx` | Current/comparison fetching plus pure card view |
| `src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx` | Static rendering tests for loading and display states |
| `src/app/(authed)/dashboard/AnalyticsStatCard.tsx` | Accept `actualCost` as a lower-is-better metric key |
| `src/app/(authed)/dashboard/TripleWhaleDashboard.tsx` | Insert the card in the fourth position and pass authoritative filters/ranges |
| `src/app/(authed)/dashboard/dashboard-analytics.test.tsx` | Protect eight-card order, skeleton count, and Existing Cost terminology |

### Task 1: Build the pure Actual Cost card model

**Files:**
- Create: `src/lib/analytics/actual-cost-card.ts`
- Create: `src/lib/analytics/actual-cost-card.test.ts`

**Interfaces:**
- Consumes: `DashboardOrderAnalytics` and `DashboardOrderDailyPoint` from `@/lib/analytics/dashboard-orders`, `DateRange` from `@/lib/triple-whale/date-ranges`, and `MetricSummary` from `@/lib/triple-whale/analytics`.
- Produces: `actualCostRequestUrl(...)` and `buildActualCostCardModel(...)` for the client card.

- [ ] **Step 1: Write failing request URL tests**

Create `actual-cost-card.test.ts` and protect current/all-shops and selected-shop queries:

```ts
import { describe, expect, it } from "vitest";

import {
  actualCostRequestUrl,
  buildActualCostCardModel,
} from "./actual-cost-card";

describe("actualCostRequestUrl", () => {
  it("builds an all-shops request", () => {
    expect(
      actualCostRequestUrl({ from: "2026-08-13", to: "2026-08-13" }, ""),
    ).toBe("/api/dashboard/order-analytics?from=2026-08-13&to=2026-08-13");
  });

  it("adds the selected Triple Whale shop", () => {
    expect(
      actualCostRequestUrl({ from: "2026-08-13", to: "2026-08-13" }, "mc"),
    ).toBe(
      "/api/dashboard/order-analytics?from=2026-08-13&to=2026-08-13&shopId=mc",
    );
  });
});
```

- [ ] **Step 2: Write failing coverage and comparison model tests**

Use this fixture builder:

```ts
function stats(input: {
  orderCount: number;
  ready: number;
  pending: number;
  cost: number | null;
}) {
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
```

Add these exact contracts:

```ts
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
```

Add one comparison-error test requiring `statusText: "Comparison unavailable"`, the complete current amount, and `showTrend: false`.

- [ ] **Step 3: Run the pure tests and verify RED**

```bash
pnpm exec vitest run src/lib/analytics/actual-cost-card.test.ts
```

Expected: FAIL because `actual-cost-card.ts` does not exist.

- [ ] **Step 4: Implement the model interfaces and request URL**

Create `actual-cost-card.ts` with these exported contracts:

```ts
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

export function actualCostRequestUrl(range: DateRange, selectedShopId: string): string;
export function buildActualCostCardModel(
  input: BuildActualCostCardModelInput,
): ActualCostCardModel;
```

Build the URL only with `from`, `to`, and optional `shopId`; do not send a client-controlled timezone.

- [ ] **Step 5: Implement complete and partial coverage rules**

Use these helpers and precedence:

```ts
function complete(stats: DashboardOrderAnalytics): boolean {
  return stats.pendingCostOrderCount === 0 &&
    stats.actualCostOrderCount === stats.orderCount;
}

function amount(stats: DashboardOrderAnalytics): number | null {
  if (stats.orderCount === 0) return 0;
  return stats.actualCostOrderCount > 0 ? stats.actualTotalCost : null;
}

function points(daily: DashboardOrderDailyPoint[]): ActualCostCardPoint[] {
  return daily.map((point) => ({
    date: point.date,
    current: point.actualTotalCost ?? 0,
    previous: null,
  }));
}
```

Apply states in this order: unlinked, no current orders, partial current, comparison disabled, comparison error, missing/partial comparison, then complete comparison. For complete comparison, calculate:

```ts
const absoluteChange = currentAmount - previousAmount;
const percentChange = previousAmount === 0
  ? null
  : (absoluteChange / Math.abs(previousAmount)) * 100;
const direction = absoluteChange > 0 ? "up" : absoluteChange < 0 ? "down" : "flat";
```

Every non-comparable state returns `previous`, `absoluteChange`, and `percentChange` as `null`, `direction: "none"`, and `showTrend: false`.

- [ ] **Step 6: Run the pure model tests and verify GREEN**

```bash
pnpm exec vitest run src/lib/analytics/actual-cost-card.test.ts
```

Expected: all request URL and state-model tests pass.

- [ ] **Step 7: Commit the pure model during implementation**

```bash
git add src/lib/analytics/actual-cost-card.ts src/lib/analytics/actual-cost-card.test.ts
git commit -m "feat: model dashboard actual cost KPI"
```

### Task 2: Build the isolated Actual Cost card

**Files:**
- Create: `src/app/(authed)/dashboard/ActualCostMetricCard.tsx`
- Create: `src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx`
- Modify: `src/app/(authed)/dashboard/AnalyticsStatCard.tsx`

**Interfaces:**
- Consumes: `actualCostRequestUrl`, `buildActualCostCardModel`, `DateRange`, and the existing `AnalyticsStatCard` presentation contract.
- Produces: `ActualCostMetricCard` with current/comparison fetching and exported `ActualCostMetricCardView` for static rendering tests.

- [ ] **Step 1: Write failing static presentation tests**

Create `ActualCostMetricCard.test.tsx`. Export and render `ActualCostMetricCardView` with model objects rather than running client effects.

```tsx
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ActualCostMetricCardView } from "./ActualCostMetricCard";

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
```

Add static cases requiring:

- loading renders one `analytics-stat-card` skeleton;
- `Store not linked` renders `—`;
- `Actual cost unavailable` renders `—` without affecting another component;
- a complete `direction: "down"` model renders `20.0% decrease`, the comparison label, and the favorable screen-reader text.

- [ ] **Step 2: Run the card test and verify RED**

```bash
pnpm exec vitest run 'src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx'
```

Expected: FAIL because the card does not exist.

- [ ] **Step 3: Extend the shared card metric key safely**

In `AnalyticsStatCard.tsx`, define:

```ts
type AnalyticsStatCardMetricKey = AnalyticsMetricKey | "actualCost";
```

Use it for the `metricKey` prop and update favorable direction logic:

```ts
const lowerIsBetter =
  metricKey === "blendedAdSpend" ||
  metricKey === "totalCost" ||
  metricKey === "actualCost";
```

Do not add `actualCost` to `AnalyticsMetricKey`; that type continues to describe persisted Triple Whale metrics only.

- [ ] **Step 4: Implement the pure card view**

Export:

```ts
export function ActualCostMetricCardView({
  comparisonLabel,
  loading,
  model,
}: {
  comparisonLabel?: string;
  loading: boolean;
  model: ActualCostCardModel;
})
```

When loading, return a single card-sized skeleton that retains visible or screen-reader `Actual Cost` text so static structure and assistive technology can identify the fourth card. Otherwise render:

```tsx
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
```

- [ ] **Step 5: Implement current/comparison fetching with isolated failures**

Export the client wrapper with this interface:

```ts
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
})
```

Use one `AbortController` per effect. Fetch the current request and optional comparison request with `Promise.allSettled`. Parse successful payloads as:

```ts
interface ActualCostApiResponse {
  shopMapped: boolean;
  stats: DashboardOrderAnalytics;
  error?: string;
}
```

Required behavior:

```ts
const currentUrl = actualCostRequestUrl(currentRange, selectedShopId);
const comparisonUrl = comparisonRange
  ? actualCostRequestUrl(comparisonRange, selectedShopId)
  : null;
```

- If the current request fails, render an unavailable model with `metric.current = null`, `statusText = "Actual cost unavailable"`, and no trend.
- If only comparison fails, retain current data and call the model with `comparisonError: true`.
- If `comparisonRange` is null, make no second request and call the model with `comparisonRequested: false`.
- Abort both requests on prop changes/unmount and ignore `AbortError` without committing stale state.
- Do not call InkHub, mutate orders, or hook into Triple Whale Sync All.

- [ ] **Step 6: Run card and shared presentation tests**

```bash
pnpm exec vitest run \
  'src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx' \
  'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
```

Expected: Actual Cost view tests pass and existing dashboard card behavior remains green.

- [ ] **Step 7: Commit the isolated card during implementation**

```bash
git add 'src/app/(authed)/dashboard/ActualCostMetricCard.tsx' 'src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx' 'src/app/(authed)/dashboard/AnalyticsStatCard.tsx'
git commit -m "feat: add actual cost dashboard card"
```

### Task 3: Insert Actual Cost into the primary KPI grid

**Files:**
- Modify: `src/app/(authed)/dashboard/TripleWhaleDashboard.tsx`
- Modify: `src/app/(authed)/dashboard/dashboard-analytics.test.tsx`

**Interfaces:**
- Consumes: `ActualCostMetricCard`, authoritative `data.currentRange`, `data.comparisonRange`, dashboard comparison label, and selected Triple Whale shop id.
- Produces: an eight-card responsive KPI grid ordered `Expected Cost < Actual Cost < Net Profit`.

- [ ] **Step 1: Write failing dashboard-order and skeleton tests**

Extend the existing dashboard static-render contract:

```ts
expect(markup).toContain("Expected Cost");
expect(markup.indexOf("Expected Cost")).toBeLessThan(markup.indexOf("Actual Cost"));
expect(markup.indexOf("Actual Cost")).toBeLessThan(markup.indexOf("Net Profit"));
expect(markup.match(/analytics-stat-card/g)).toHaveLength(8);
```

Update the initial skeleton assertion:

```ts
expect(markup.match(/card animate-pulse analytics-stat-card/g)).toHaveLength(8);
```

Retain the existing assertions that Designs and Active Listings occur before Quick Start and that `Orders by listing` is not restored.

- [ ] **Step 2: Run the dashboard test and verify RED**

```bash
pnpm exec vitest run 'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
```

Expected: FAIL because the rendered grid and skeleton still contain seven cards and no Actual Cost card.

- [ ] **Step 3: Add the Actual Cost skeleton in the fourth position**

Keep Triple Whale and workspace card arrays source-specific. Build the skeleton order explicitly:

```ts
const ACTUAL_COST_CARD = { key: "actualCost", label: "Actual Cost", currency: true } as const;
const SKELETON_CARDS = [
  ...METRIC_CARDS.slice(0, 3),
  ACTUAL_COST_CARD,
  ...METRIC_CARDS.slice(3),
  ...WORKSPACE_CARDS,
];
```

Do not add Actual Cost to `METRIC_CARDS`, because that array indexes Triple Whale `analytics.metrics` and `analytics.daily`.

- [ ] **Step 4: Pass authoritative ranges into `AnalyticsMetricCards`**

Extend its props:

```ts
{
  comparisonLabel?: string;
  comparisonRange: DateRange | null;
  currentRange: DateRange;
  data: AnalyticsMetricCardsData;
  selectedShopId: string;
}
```

At the dashboard call site, pass:

```tsx
<AnalyticsMetricCards
  comparisonLabel={comparisonLabel(data.comparisonRange)}
  comparisonRange={data.comparisonRange}
  currentRange={data.currentRange}
  data={data}
  selectedShopId={filters.selectedShopId}
/>
```

Use the server response ranges rather than recomputing them in the Actual Cost card.

- [ ] **Step 5: Render Actual Cost after Expected Cost**

Add a top-level static import for `ActualCostMetricCard`. While mapping Triple Whale cards, use a keyed Fragment and insert:

```tsx
{card.key === "totalCost" && (
  <ActualCostMetricCard
    comparisonLabel={metricComparisonLabel}
    comparisonRange={comparisonRange}
    currentRange={currentRange}
    selectedShopId={selectedShopId}
  />
)}
```

Keep all existing Triple Whale cards and workspace cards unchanged. Keep `.dashboard-kpi-grid` unchanged so eight cards continue using responsive auto-fit wrapping without horizontal scrolling.

- [ ] **Step 6: Run dashboard structure tests and verify GREEN**

```bash
pnpm exec vitest run \
  'src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx' \
  'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
```

Expected: card order, eight skeletons, responsive structure contracts, and existing dashboard ordering pass.

- [ ] **Step 7: Commit dashboard integration during implementation**

```bash
git add 'src/app/(authed)/dashboard/TripleWhaleDashboard.tsx' 'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
git commit -m "feat: show actual cost in dashboard KPIs"
```

### Task 4: Verify source separation and regression boundaries

**Files:**
- Verify only: all files from Tasks 1-3

**Interfaces:**
- Consumes: completed model, card, and grid integration.
- Produces: evidence that Actual Cost is visible and honest without changing Triple Whale or InkHub persistence behavior.

- [ ] **Step 1: Run the focused Actual Cost and order-analytics suite**

```bash
pnpm exec vitest run \
  src/lib/analytics/actual-cost-card.test.ts \
  src/lib/analytics/dashboard-orders.test.ts \
  src/app/api/dashboard/order-analytics/route.test.ts \
  'src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx' \
  'src/app/(authed)/dashboard/DashboardOrderAnalytics.test.tsx' \
  'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
```

Expected: all model, existing API, legacy panel, new card, and grid tests pass.

- [ ] **Step 2: Run adjacent dashboard regressions**

```bash
pnpm exec vitest run \
  src/lib/triple-whale/analytics.test.ts \
  'src/app/(authed)/dashboard/SalesTargetCard.test.tsx' \
  'src/app/(authed)/dashboard/ShopifyProductSalesTable.test.tsx'
```

Expected: Triple Whale analytics, Sales Target, and Shopify product sales behavior remain green.

- [ ] **Step 3: Run formatting and static checks**

```bash
pnpm exec biome check \
  src/lib/analytics/actual-cost-card.ts \
  src/lib/analytics/actual-cost-card.test.ts \
  'src/app/(authed)/dashboard/ActualCostMetricCard.tsx' \
  'src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx' \
  'src/app/(authed)/dashboard/AnalyticsStatCard.tsx' \
  'src/app/(authed)/dashboard/TripleWhaleDashboard.tsx' \
  'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
git diff --check
```

Expected: Biome and whitespace checks pass.

- [ ] **Step 4: Run the production build**

```bash
pnpm run build
```

Expected: Next.js production build succeeds. Report unrelated baseline warnings separately.

- [ ] **Step 5: Review the exact task diff**

```bash
git diff -- \
  src/lib/analytics/actual-cost-card.ts \
  src/lib/analytics/actual-cost-card.test.ts \
  'src/app/(authed)/dashboard/ActualCostMetricCard.tsx' \
  'src/app/(authed)/dashboard/ActualCostMetricCard.test.tsx' \
  'src/app/(authed)/dashboard/AnalyticsStatCard.tsx' \
  'src/app/(authed)/dashboard/TripleWhaleDashboard.tsx' \
  'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
git status --short
```

Expected: no Prisma schema, migration, Triple Whale client/sync, InkHub sync, queue, Sales Target, or unrelated dirty-worktree files are included.

- [ ] **Step 6: Report implementation boundaries before any rollout**

Report focused tests, adjacent regressions, build, diff check, exact files changed, and the fact that no database/provider synchronization is required. Deployment still requires separate authorization.

## Self-Review Results

- Spec coverage: card order, source separation, READY/PENDING coverage, partial amount, comparison completeness, lower-is-better semantics, no-comparison mode, loading, errors, unlinked shop, skeleton count, responsive grid, and Sync All boundary are covered.
- Placeholder scan: no deferred implementation language or unresolved product decision remains.
- Type consistency: `DashboardOrderAnalytics`, `MetricSummary`, `DateRange`, `ActualCostCardModel`, `actualCostRequestUrl`, `buildActualCostCardModel`, `ActualCostMetricCardView`, and `ActualCostMetricCard` are used consistently across tasks.
- Scope boundary: this plan adds only the KPI card and reuses existing stored InkHub cost data; it does not restore the legacy Orders-by-listing panel or change persistence.
