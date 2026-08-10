# Shopify Sales Target Dashboard Design

**Date:** 2026-08-08
**Status:** Approved for implementation

## Goal

Replace the dashboard's `Orders by listing` card with a Shopify-native sales-target card. The card compares actual Shopify `total_sales` against an independently configured target for either a calendar month or a calendar quarter.

The target operates at two separate levels:

- **Workspace level:** shown when `All shops` is selected. The target is entered directly for the workspace and is not calculated from store targets.
- **Store level:** shown when one shop is selected. The target belongs only to the mapped internal Store.

Actual sales always come from Shopify Analytics through ShopifyQL. Targets are application-owned planning data stored in PostgreSQL.

## Confirmed Product Decisions

- The Current value uses Shopify `total_sales`, not Triple Whale Order Revenue or local orders.
- The card supports `Month` and `Quarter` modes.
- The default mode is Month and the default period is the current calendar month.
- Month and quarter targets are independent records.
- Workspace and store targets are independent records.
- The workspace target is not the sum of store targets.
- Workspace Current is the sum of successful Shopify Total Sales responses for the selected period.
- All connected shops are assumed to use one currency. The server still detects and rejects a mixed-currency aggregate rather than silently adding unlike currencies.
- The card replaces `Orders by listing` in the dashboard render order.
- Existing Orders-by-listing source files and API remain intact; they are only removed from the dashboard composition in this phase.
- If no target exists, the card shows Current and a contextual Set target prompt. It does not show an empty gauge.
- Target creation and editing happen inline from the card through a dialog.
- The period's inclusive start and end dates are stored on the target record and returned to the UI.
- Dashboard date and comparison filters do not control this card. It has its own Month/Quarter and period controls.

## User Experience

### Placement

The target card renders after `Total sales by product`, in the position currently occupied by `Orders by listing`.

Current dashboard order:

1. Dashboard filters
2. Primary analytics KPI cards
3. Total sales by product
4. Orders by listing
5. Analytics charts

New dashboard order:

1. Dashboard filters
2. Primary analytics KPI cards
3. Total sales by product
4. Shopify sales target
5. Analytics charts

### Header controls

The card header contains:

- Dynamic title: `Aug total sales` or `Q3 total sales`.
- Status: `In progress`, `Completed`, or `Upcoming` with an icon and text. Color is not the only status indicator.
- Accessible segmented control: `Month | Quarter`.
- Period selector:
  - Month mode selects a calendar month and year.
  - Quarter mode selects `Q1` through `Q4` and a year.
- `Set target` when the selected scope/period has no target.
- `Edit target` when a target exists.

The selected target period is local to this card and does not modify the dashboard's existing date filter.

### Target missing state

When Shopify Current is available but no target is saved:

- Show Current prominently with its currency.
- Show the selected inclusive time period.
- Show a contextual message such as `Set a target for Aug 2026 to track progress`.
- Show a primary `Set target` action.
- Do not render an empty semicircle, `0%`, or a fake target of zero.

When Shopify Current is unavailable, show the actionable Shopify readiness reason instead of `$0`.

### Target configured state

When a target exists, render a semicircular progress gauge matching the supplied reference:

- The center displays the actual percentage.
- The SVG progress arc is visually capped at 100%.
- The text percentage is not capped; exceeding the target may display `126%`.
- The card also displays exact text values for accessibility:
  - Current
  - Target
  - Time period
  - Days left for an in-progress period
- Completed periods display `Completed` instead of a positive Days-left value.
- Upcoming periods display `Upcoming`; Days left remains unset until the period starts.

Percentage is calculated as:

```text
currentTotalSales / targetAmount * 100
```

Money arithmetic uses decimal-safe server-side arithmetic. The browser receives decimal strings and a calculated percentage.

### Responsive behavior

- Desktop uses a two-region card: gauge and status on the left, supporting values on the right/bottom grid.
- Mobile stacks the gauge and values vertically.
- The card must fit a 375px viewport without horizontal scrolling.
- Target actions remain visible without relying on hover.
- Buttons have visible keyboard focus and stable hover states without scale-based layout shifts.
- Loading longer than 300ms displays a skeleton or spinner.
- Save/Edit buttons are disabled and show progress while a mutation is active.
- Reduced-motion preferences disable decorative gauge transitions.

### Visual system

The implementation follows the existing dashboard typography, spacing, colors, cards, buttons, and Lucide icon set. It does not introduce a new font or a parallel design system.

`ui-ux-pro-max` guidance applied:

- A gauge is appropriate for performance-versus-target.
- Exact Current, Target, and percentage labels accompany the visual chart.
- Empty states include a clear next action.
- Loading and mutation states provide immediate feedback.
- Text contrast and focus states meet dashboard accessibility expectations.
- The gauge uses a lightweight custom SVG instead of adding a new chart dependency.

## Period Semantics

### Month

For August 2026:

```text
periodStart = 2026-08-01
periodEnd   = 2026-08-31
```

### Quarter

For Q3 2026:

```text
periodStart = 2026-07-01
periodEnd   = 2026-09-30
```

### Current sales query window

The target record always stores the complete planned period. Shopify Current uses an effective query end:

- In-progress period: `effectiveTo = today`.
- Completed period: `effectiveTo = periodEnd`.
- Upcoming period: do not call Shopify; Current is a legitimate zero and status is Upcoming.

The date range sent to Shopify is inclusive. Each store interprets the dates using its own Shopify reporting calendar, consistent with the existing product-sales report.

UI status and Days-left calculations use the dashboard tenant timezone:

- In progress: `daysLeft` is the number of calendar days after today through `periodEnd`. For Aug 7 through Aug 31, this is 24.
- Completed: `daysLeft = 0` and the UI displays Completed.
- Upcoming: `daysLeft = null` and the UI displays Upcoming.

## Data Model

Create two enums:

```prisma
enum SalesTargetScope {
  WORKSPACE
  STORE
}

enum SalesTargetPeriodType {
  MONTH
  QUARTER
}
```

Create a dedicated target model:

```prisma
model SalesTarget {
  id            String                @id @default(cuid())
  tenantId      String                @map("tenant_id")
  scope         SalesTargetScope
  scopeKey      String                @map("scope_key")
  storeId       String?               @map("store_id")
  periodType    SalesTargetPeriodType @map("period_type")
  periodStart   DateTime              @map("period_start") @db.Date
  periodEnd     DateTime              @map("period_end") @db.Date
  currencyCode  String                @map("currency_code")
  targetAmount  Decimal               @map("target_amount") @db.Decimal(14, 2)
  createdBy     String?               @map("created_by")
  updatedBy     String?               @map("updated_by")
  createdAt     DateTime              @default(now()) @map("created_at")
  updatedAt     DateTime              @updatedAt @map("updated_at")

  tenant Tenant @relation(fields: [tenantId], references: [id], onDelete: Cascade)
  store  Store? @relation(fields: [storeId], references: [id], onDelete: Cascade)

  @@unique([tenantId, scopeKey, periodType, periodStart])
  @@index([tenantId, periodType, periodStart])
  @@index([storeId, periodType, periodStart])
  @@map("sales_targets")
}
```

Add the corresponding `salesTargets` relations to Tenant and Store.

### Scope key contract

- Workspace: `scope = WORKSPACE`, `scopeKey = workspace`, `storeId = null`.
- Store: `scope = STORE`, `scopeKey = store:{internalStoreId}`, `storeId = internalStoreId`.

`scopeKey` exists because PostgreSQL unique constraints permit multiple null values. A unique key containing only nullable `storeId` would not reliably prevent duplicate workspace targets.

### Data invariants

- `periodStart` and `periodEnd` are calculated on the server from `periodType` and the selected period key.
- The client cannot provide arbitrary start/end dates.
- `periodEnd >= periodStart`.
- Month records start on day 1 and end on that month's final day.
- Quarter records start on Jan 1, Apr 1, Jul 1, or Oct 1 and end on the corresponding quarter's final day.
- `targetAmount > 0` and has at most two decimal places.
- Currency is inferred from persisted Store currency metadata and successful Shopify snapshots; the client cannot select it.
- Workspace and store records never inherit from or overwrite one another.
- Month and quarter records never inherit from or overwrite one another.

## API Contract

### Read target progress

```text
GET /api/dashboard/sales-target?periodType=MONTH&period=2026-08&shopId=<optional>
GET /api/dashboard/sales-target?periodType=QUARTER&period=2026-Q3&shopId=<optional>
```

An empty `shopId` means workspace scope. A non-empty `shopId` remains the existing Triple Whale credential ID used by the dashboard selector.

Example response:

```ts
type SalesTargetProgressResponse = {
  scope: {
    type: "WORKSPACE" | "STORE";
    shopId: string | null;
    storeId: string | null;
    label: string;
  };
  period: {
    type: "MONTH" | "QUARTER";
    key: string;
    label: string;
    start: string;
    end: string;
    status: "in_progress" | "completed" | "upcoming";
    daysLeft: number | null;
  };
  current: {
    amount: string | null;
    currencyCode: string | null;
    partial: boolean;
    loadedStores: number;
    totalStores: number;
    stores: ShopifyProductSalesStoreStatus[];
  };
  target: {
    id: string;
    amount: string;
    currencyCode: string;
  } | null;
  progress: {
    percentage: number;
    visualPercentage: number;
  } | null;
};
```

Rules:

- `current.amount = null` when no selected store can provide Shopify sales. This is unavailable data, not zero.
- `current.amount = "0"` for a legitimate future period or a successful empty Shopify report.
- `progress = null` when target or Current is unavailable.
- `visualPercentage` is clamped to `0..100`; `percentage` retains the actual value.
- Operational Shopify failures remain store-level statuses in an HTTP 200 response so partial workspace progress can render.
- Invalid parameters, unauthorized shop IDs, unmapped selected shops, and currency conflicts return a safe 4xx response.

### Create or edit a target

```text
PUT /api/dashboard/sales-target
```

Request:

```ts
type SaveSalesTargetRequest = {
  periodType: "MONTH" | "QUARTER";
  period: string;
  shopId: string | null;
  targetAmount: string;
};
```

The server:

1. Requires the existing dashboard/store feature authorization.
2. Validates the target amount as a positive decimal with at most two fraction digits.
3. Resolves workspace versus tenant-owned Triple Whale shop scope.
4. Maps a selected Triple Whale domain to a non-deleted internal Store in the same tenant.
5. Derives `scopeKey`, period dates, and currency.
6. Upserts the target by the unique target identity.
7. Records the acting user IDs for auditability.
8. Returns the saved target and normalized period.

The API does not accept `tenantId`, internal `storeId`, `scopeKey`, currency, `periodStart`, or `periodEnd` from the browser.

## Shopify Current Data Flow

The Current amount reuses the existing Shopify product-sales report service and its per-store Redis cache rather than reconstructing Shopify sales from Triple Whale or local orders.

For each selected store:

1. Verify internal Store mapping, token, persisted `read_reports`, and currency.
2. Use the target period's `periodStart` and effective query end.
3. Load the existing Shopify product-sales snapshot through:

```text
shopify-product-sales:v1:{tenantId}:{storeId}:{from}:{to}
```

4. Use the snapshot's Shopify `totals.totalSales`; do not sum visible product rows.
5. Preserve the existing Redis `EX 600` data TTL and `NX PX 30000` fill lock.
6. Accumulate workspace totals with decimal-safe arithmetic.

The target endpoint does not return product rows. It consumes only the snapshot totals and store statuses.

### Workspace behavior

- Select the same Triple Whale credential set represented by All shops.
- Map each credential to a tenant-owned internal Store.
- Load stores with the existing maximum concurrency of three.
- Sum only successful Shopify totals.
- If at least one store is unavailable, mark Current and progress as partial.
- Never count an unavailable store as zero.
- Verify all successful totals use the same currency before calculating workspace Current.
- The workspace target remains a separate manually entered record.

### Store behavior

- Validate the selected Triple Whale credential belongs to the tenant.
- Map its domain to one internal Store.
- Read only that store's Shopify Current and target.
- A missing mapping, token, currency, or `read_reports` scope produces an actionable unavailable state.

## Frontend Component Boundaries

Create `SalesTargetCard.tsx` with two layers:

- `SalesTargetPanel`: static presentation for configured, missing-target, partial, unavailable, completed, and upcoming states.
- Default client wrapper: period state, GET/PUT requests, stale-request cancellation, loading, save dialog, retry, and response reconciliation.

Suggested internal presentation units:

- `PeriodTypeSegmentedControl`
- `PeriodSelector`
- `SalesTargetGauge`
- `SalesTargetMetrics`
- `SalesTargetDialog`
- `ShopifyReadinessNotice`

Props from `TripleWhaleDashboard`:

```tsx
<SalesTargetCard selectedShopId={filters.selectedShopId} timezone={timezone} />
```

The card must not consume `filters.from`, `filters.to`, or comparison state.

Replace the dashboard render:

```tsx
<DashboardOrderAnalytics ... />
```

with the target card. Do not delete the Orders-by-listing route/component/tests in this phase.

## Loading and Interaction

- On mount, default to the current Month and fetch progress.
- Changing Month/Quarter resets to the current corresponding period unless the user explicitly selects another period.
- Changing scope through the existing shop selector reloads the same selected target period for the new scope.
- Changing period or scope aborts the prior GET request.
- The previous scope/period's values are never shown under the new selection.
- Opening Set/Edit target pre-fills the current target amount when available.
- Save disables the action and shows progress.
- Successful save closes the dialog and updates Target/progress without requiring a page refresh.
- Failed save keeps the dialog open, preserves input, and displays a safe inline error.
- Retry reloads Shopify Current and the persisted target.

## Error and Empty States

### Target missing

Not an error. Show Current and Set target guidance.

### Missing Shopify scope or token

Do not display zero. Show the mapped store name, safe reason, and reconnect guidance.

### Partial workspace data

Show available Current and progress with:

```text
Partial · 4/6 stores loaded
```

Expose unavailable store reasons in a compact disclosure. Do not duplicate the same errors in multiple places in the card.

### All stores unavailable

Do not render a gauge. Show `Shopify Total Sales unavailable` and the readiness actions/reasons.

### Currency conflict

Do not calculate a workspace gauge. Show that workspace targets require one reporting currency and list the detected currencies without exposing credentials.

### Redis unavailable

Use the existing direct-Shopify fallback. Cache availability must not determine correctness.

### Shopify lock held

Follow the existing one-second polling behavior and 30-second timeout. Preserve any successful store totals and mark timed-out stores unavailable.

## Security and Tenant Isolation

- Authenticate GET and PUT through the existing feature guard.
- Resolve tenant identity only from the authenticated session.
- Validate requested Triple Whale credentials by `id + tenantId`.
- Map Stores by `tenantId + shopifyDomain + deletedAt: null`.
- Never serialize encrypted Shopify credentials.
- Never log target requests together with access tokens or Shopify response bodies.
- Infer currency and target owner server-side.
- Use decimal strings in API contracts to avoid binary floating-point target corruption.

## Testing Strategy

### Period utilities

- Current, past, and future month normalization.
- Current, past, and future quarter normalization.
- Leap-year February.
- Quarter/year boundaries.
- Inclusive period labels and exact `periodEnd`.
- Days-left behavior matching Aug 7 → Aug 31 = 24.
- Invalid Month/Quarter keys.

### Target repository/service

- Workspace target identity is independent from every Store target.
- Store A and Store B targets are independent.
- Month and Quarter targets are independent.
- PUT creates and then updates the same unique record.
- Target amount rejects zero, negative, exponent notation, extra decimals, and malformed strings.
- Server ignores/does not accept client-controlled tenant, scope, currency, and dates.
- Tenant cannot read or mutate another tenant's targets.
- Selected Triple Whale credential must belong to the tenant and map to a Store.
- Period start/end values are persisted exactly.

### Shopify Current calculation

- Current period ends today.
- Completed period ends at `periodEnd`.
- Upcoming period returns zero without calling Shopify.
- Successful empty Shopify report remains a legitimate zero.
- Workspace uses Shopify snapshot totals, not product-row sums.
- Partial stores are disclosed and not counted as zero.
- All unavailable stores produce `current.amount = null`.
- Mixed currencies refuse aggregation.
- Percentage arithmetic is decimal-safe.
- Visual percentage clamps at 100 while actual percentage may exceed 100.

### API route

- Strict request parsing for Month and Quarter.
- Workspace and selected-store reads.
- Auth and tenant isolation.
- Valid and invalid target saves.
- Safe 4xx request errors versus HTTP 200 operational store statuses.
- No public cache headers on tenant data.

### UI

- Card replaces Orders by listing in dashboard order.
- Orders-by-listing files remain unchanged.
- All shops renders Workspace scope.
- Selected shop renders Store scope.
- Missing target shows Current and Set target without a gauge.
- Configured target shows gauge and all reference metrics.
- Month and Quarter controls update period labels.
- Partial, unavailable, completed, and upcoming states.
- Set/Edit dialog validation and save loading state.
- Stale GET requests are aborted or ignored.
- Mobile markup/layout does not require horizontal scrolling.
- Gauge has accessible text and does not rely only on color.

### Regression verification

- Existing Shopify product-sales tests continue to pass.
- Existing Triple Whale dashboard/filter tests continue to pass.
- Orders-by-listing component and API tests remain green even though the panel is no longer rendered.
- Prisma schema validates and client generation succeeds.
- Next.js production build passes.
- `git diff --check` passes.

## Acceptance Criteria

- All shops shows a manually entered workspace Month/Quarter target.
- A selected shop shows its own independently entered Month/Quarter target.
- Current always uses Shopify Total Sales.
- Workspace target is never derived from store targets.
- Month targets are never derived from Quarter targets or vice versa.
- Period start and end are persisted and shown exactly in the UI.
- Missing target shows Current and a Set target action without an empty gauge.
- Configured target matches the approved semicircle reference and displays exact text values.
- Current periods show correct Days left; completed/upcoming periods show clear status.
- Partial Shopify data is labeled and unavailable stores are not counted as zero.
- All currency arithmetic is decimal-safe and cross-currency totals are rejected.
- Target writes are tenant-scoped and server-derived owner/date/currency fields cannot be spoofed.
- Sales Target replaces Orders by listing in the dashboard without deleting the old subsystem.
- The card is accessible and responsive at 375px, 768px, 1024px, and 1440px.

## Out of Scope

- Currency conversion.
- Deriving workspace targets from store targets.
- Deriving quarter targets from monthly targets.
- Arbitrary custom-date targets.
- Daily, weekly, or yearly target types.
- Target notifications, email alerts, or scheduled reminders.
- Forecasting or projected end-of-period sales.
- Per-user targets.
- Deleting the Orders-by-listing backend and component files.
- Editing Shopify app scopes or reconnecting live stores.
- Deploying the migration or changing production data in this design phase.
