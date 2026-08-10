# Shopify Sales Target Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the dashboard's rendered `Orders by listing` panel with a Shopify `total_sales` target card that supports independent workspace/store targets for calendar months and quarters.

**Architecture:** Keep the existing Shopify product-sales report and Redis cache as the source of Current sales. Add a tenant-scoped `SalesTarget` model for planning data, a pure period/amount domain layer, a server-side progress service that aggregates successful Shopify snapshots with decimal arithmetic, a private dashboard API, and a client card that owns Month/Quarter selection, loading, retry, and target editing. The existing Orders-by-listing subsystem remains intact but is no longer composed into the dashboard.

**Tech Stack:** Next.js 16 App Router, React 19 client components, TypeScript, Prisma 7/PostgreSQL, existing `date-fns-tz`, Redis-backed Shopify product-sales cache, Vitest, existing dashboard CSS variables and Lucide icons.

## Global Constraints

- Preserve all pre-existing dirty worktree changes; only modify files explicitly listed below.
- Do not stage, commit, push, deploy, or mutate production data in this implementation pass.
- Do not delete or refactor the existing Orders-by-listing route, component, or tests.
- The browser may submit only `periodType`, `period`, `shopId`, and `targetAmount`; tenant, internal store, scope key, currency, and dates are server-derived.
- Use static top-level imports. Do not add dynamic `import()` calls.
- Use decimal strings/`Prisma.Decimal` for money; never use binary floating-point sums for Shopify totals or targets.
- Keep target API responses private with `Cache-Control: private, no-store`.
- Use the existing `requireFeature("stores")` guard and authenticated tenant for every read/write.
- Run each focused test immediately after adding the failing test and again after implementation; do not skip the red/green loop.

---

## Task 1: Add pure period and target-amount domain logic

**Files:**

- Create `src/lib/analytics/sales-target-period.ts`.
- Create `src/lib/analytics/sales-target-period.test.ts`.
- Create `src/lib/analytics/sales-target-amount.ts`.
- Create `src/lib/analytics/sales-target-amount.test.ts`.

- [x] **1.1 Write failing period tests first.** Cover the exported period contract with deterministic `today` values:
  - `MONTH` key `2026-08` normalizes to `2026-08-01` through `2026-08-31`, label `Aug 2026`, and `in_progress` on `2026-08-07`.
  - `QUARTER` key `2026-Q3` normalizes to `2026-07-01` through `2026-09-30`, label `Q3 2026`, and `daysLeft = 54` on `2026-08-07`.
  - A past period is `completed` with `daysLeft = 0`; a future period is `upcoming` with `daysLeft = null`.
  - The in-progress calculation matches the approved example: Aug 7 through Aug 31 gives `24` days left.
  - February 2028 ends on Feb 29; Q1/Q4 year boundaries produce exact dates.
  - Invalid month keys, invalid quarter keys, impossible months, and mismatched period formats throw a stable validation error.

- [x] **1.2 Run only the new period test and confirm it fails** because the module does not exist yet:
  `pnpm exec vitest run src/lib/analytics/sales-target-period.test.ts`.

- [x] **1.3 Implement the period module** with explicit exported types and functions:
  - `SalesTargetPeriodType = "MONTH" | "QUARTER"`.
  - `SalesTargetPeriodStatus = "in_progress" | "completed" | "upcoming"`.
  - `SalesTargetPeriod` containing `type`, `key`, `label`, `start`, `end`, `status`, `daysLeft`, and `effectiveTo`.
  - `normalizeSalesTargetPeriod({ periodType, period, today })`, where all date inputs/outputs are `YYYY-MM-DD` and `today` is injected for tests.
  - Validate month with `YYYY-MM` and quarter with `YYYY-Q1` through `YYYY-Q4`; calculate month-end and quarter-end without local-machine timezone dependence.
  - For an in-progress period set `effectiveTo=today`; for a completed period set `effectiveTo=end`; for an upcoming period set `effectiveTo=null`.

- [x] **1.4 Write failing target-amount tests** for the public parser. Assert acceptance of positive values with at most two fractional digits and rejection of zero, negative, exponent notation, extra decimals, whitespace-only, empty, malformed, and non-finite input.

- [x] **1.5 Run the amount test and confirm it fails**, then implement `parseSalesTargetAmount(value: unknown): Prisma.Decimal` (or an equivalent result type) in `sales-target-amount.ts`. The parser must preserve the decimal string exactly, reject exponent notation, and return a `Prisma.Decimal` with `> 0`.

- [x] **1.6 Run both new test files and `git diff --check`.** Keep the exported period and amount contracts small enough for API/service tests to use without importing React or Prisma database code.

## Task 2: Persist independent tenant/workspace/store targets

**Files:**

- Modify `prisma/schema.prisma`.
- Create `prisma/migrations/20260808100000_add_sales_targets/migration.sql`.
- Create `src/lib/analytics/sales-target-repository.ts`.
- Create `src/lib/analytics/sales-target-repository.test.ts`.

- [x] **2.1 Add the Prisma enums and model** exactly as approved:
  - `SalesTargetScope { WORKSPACE STORE }`.
  - `SalesTargetPeriodType { MONTH QUARTER }`.
  - `SalesTarget` fields `tenantId`, `scope`, `scopeKey`, nullable `storeId`, `periodType`, `periodStart`, `periodEnd`, `currencyCode`, `targetAmount Decimal @db.Decimal(14, 2)`, actor IDs, timestamps, and the `sales_targets` table mapping.
  - Add `salesTargets SalesTarget[]` to `Tenant` and `Store`.
  - Add the unique identity `[tenantId, scopeKey, periodType, periodStart]`, plus tenant/period and store/period indexes.
  - Use cascade delete from Tenant and Store to prevent orphaned planning rows.

- [x] **2.2 Write repository tests before implementation.** Use an injected fake repository/Prisma delegate to verify:
  - Workspace identity uses `scopeKey="workspace"` and never collides with Store A or Store B.
  - Store identity uses `scopeKey="store:<internalStoreId>"` and Store A/B remain independent.
  - Month and Quarter records for the same owner remain independent.
  - Create then update uses one unique target identity.
  - Persisted `periodStart`, `periodEnd`, `currencyCode`, decimal `targetAmount`, `createdBy`, and `updatedBy` are passed exactly.
  - A selected Triple Whale credential must be tenant-owned and map to a non-deleted Store; another tenant or an unmapped shop is rejected.

- [x] **2.3 Run the repository test to establish the failing baseline**, then implement `sales-target-repository.ts`:
  - Export `SalesTargetOwner` with workspace/store scope, `scopeKey`, `shopId`, nullable `storeId`, label, and currency.
  - Resolve an empty `shopId` to workspace ownership without deriving anything from store targets.
  - For a non-empty `shopId`, query `tripleWhaleCredential` by `{ id: shopId, tenantId }`, then map its domain to `{ tenantId, shopifyDomain, deletedAt: null }` Store.
  - Expose `getSalesTarget`, `upsertSalesTarget`, and `resolveSalesTargetOwner` with repository dependency injection for tests.
  - Ensure all Prisma `where` clauses include the authenticated `tenantId`.

- [x] **2.4 Generate and validate the Prisma client after the schema/migration changes:**
  `pnpm exec prisma validate && pnpm prisma generate`.

## Task 3: Build the Shopify sales-target progress service

**Files:**

- Create `src/lib/analytics/sales-target-progress.ts`.
- Create `src/lib/analytics/sales-target-progress.test.ts`.

- [x] **3.1 Write failing service tests with injected dependencies.** The tests must exercise the progress contract without live Shopify/Redis:
  - The current period passes `periodStart` and `today` as the inclusive Shopify query window.
  - A completed period passes `periodEnd`; an upcoming period returns Current `"0"` without calling the Shopify loader.
  - Successful empty reports are zero; all unavailable stores produce `current.amount=null`.
  - Workspace sums Shopify snapshot `totals.totalSales`, not visible product rows, and excludes unavailable stores instead of treating them as zero.
  - Partial results expose loaded/total counts and store statuses.
  - Mixed successful currencies return a currency-conflict state and no aggregate amount/progress.
  - A selected store uses only that store and its independently saved target.
  - Decimal target/current values produce an actual percentage and a visual percentage clamped to 100.

- [x] **3.2 Run the service test and confirm the missing module/failing assertions.** Then implement `sales-target-progress.ts` around injected boundaries:
  - Input: authenticated `tenantId`, `shopId`, normalized period, tenant timezone/today, and repository/loaders.
  - Reuse `getDashboardShopifyProductSales` or its existing dependency boundary; do not duplicate ShopifyQL or Redis logic.
  - For an in-progress/completed period call the existing report service with `from=period.start` and `to=period.effectiveTo`.
  - Read `summary.totalSalesByCurrency` from Shopify snapshots, using decimal-safe accumulation. Do not use product row totals.
  - Convert operational Shopify failures into HTTP-200 store statuses while distinguishing unavailable Current (`null`) from legitimate zero (`"0"`).
  - Resolve the target through the repository using the same owner and period identity.
  - Return the exact response shape from the approved spec: `scope`, `period`, `current`, `target`, and `progress`, including `partial`, `loadedStores`, and `totalStores`.
  - Calculate `percentage = current / target * 100` and `visualPercentage = clamp(percentage, 0, 100)`; use a bounded numeric precision suitable for UI text while preserving server decimal arithmetic.

- [x] **3.3 Add pure response helpers/tests** for status labels, current/target availability, `periodEnd`, and progress clamping. Keep them exported from the service only if the UI/API tests need them; otherwise test the returned response directly.

- [x] **3.4 Run the focused period, amount, repository, and progress tests together.** Confirm no existing Shopify product-sales tests were changed or bypassed.

## Task 4: Add the private GET/PUT dashboard API

**Files:**

- Create `src/app/api/dashboard/sales-target/route.ts`.
- Create `src/app/api/dashboard/sales-target/route.test.ts`.

- [x] **4.1 Write failing request-parser and route tests first.** Cover:
  - Strict Month and Quarter query parsing, required `periodType`/`period`, optional empty `shopId`, and invalid keys.
  - Valid workspace and selected-store reads.
  - `PUT` create and update with a decimal string amount.
  - Zero, negative, exponent, extra-decimal, malformed amounts return 400.
  - Unknown/foreign shop IDs return a safe 400 and never cross tenant boundaries.
  - Auth/feature guard short-circuits unauthenticated access.
  - Operational Shopify store failures remain a 200 response with statuses; target data responses have `private, no-store`.

- [x] **4.2 Implement parser and route handlers.**
  - `GET`: call `requireFeature("stores")`, read `twTimezone` for the session tenant, derive tenant-local `today`, normalize the requested period, resolve owner, load progress, and return JSON with no-store headers.
  - `PUT`: call the same guard, parse only `{ periodType, period, shopId, targetAmount }`, normalize the period, resolve owner/currency server-side, validate amount, upsert with `createdBy`/`updatedBy = session.userId`, then return the saved normalized progress response.
  - Use the existing default Triple Whale timezone if tenant configuration is absent.
  - Do not accept or trust client-provided `tenantId`, `storeId`, `scopeKey`, `currencyCode`, `periodStart`, or `periodEnd`.
  - Keep invalid request errors 400 and unexpected internal failures safe; do not serialize credentials or Shopify response bodies.

- [x] **4.3 Run the route tests and existing Shopify report/API tests.** Inspect the generated response for workspace, selected store, missing target, partial, future, and mixed-currency states.

## Task 5: Implement the responsive Sales Target card and replace dashboard composition

**Files:**

- Create `src/app/(authed)/dashboard/SalesTargetCard.tsx`.
- Create `src/app/(authed)/dashboard/SalesTargetCard.test.tsx`.
- Modify `src/app/(authed)/dashboard/TripleWhaleDashboard.tsx` only at the import/render boundary.
- Modify `src/app/(authed)/dashboard/dashboard-analytics.test.tsx` to assert the new composition while retaining existing Orders-by-listing tests.
- If the existing responsive dashboard CSS cannot satisfy the card without horizontal scrolling, modify only the narrowly scoped Sales Target selectors in `src/app/globals.css` and add/adjust markup assertions.

- [x] **5.1 Write failing static-render tests for the presentation contract.** Assert:
  - The heading is `Aug total sales` or `Q3 total sales` and the card exposes Month/Quarter controls.
  - Missing target shows Current plus a contextual Set target message/action and no gauge/`0%` placeholder.
  - Configured target shows accessible gauge text, actual percentage (including >100%), visual clamp semantics, Current, Target, exact `Time period` using `periodStart`/`periodEnd`, and `Days left`/Completed/Upcoming.
  - Partial/unavailable/currency-conflict states communicate status by text and do not show unavailable data as `$0`.
  - The card has no `min-width` that forces a 375px horizontal scroll and keeps focusable buttons visible.

- [x] **5.2 Run the new UI test and confirm it fails**, then implement the component with these boundaries:
  - Default client wrapper props: `{ selectedShopId: string; timezone: string }`.
  - Own `periodType` and selected period; initialize to the current month using the tenant timezone and reset to the current corresponding period when switching Month/Quarter.
  - Fetch `/api/dashboard/sales-target` with an `AbortController`; abort on scope/period changes and ignore aborted responses so old data never renders under a new selection.
  - Render a loading skeleton for requests longer than 300ms, Retry on failures, disabled Save/Edit with spinner during PUT, preserve dialog input on failed saves, and reconcile successful saves without refresh.
  - Build `SalesTargetGauge` as lightweight custom SVG with a semicircular arc; exact numeric text remains in the DOM for accessibility; respect `prefers-reduced-motion`.
  - Render missing-target, configured, partial, unavailable, future, completed, and currency-conflict states from the response rather than duplicating server calculations.
  - Use existing dashboard CSS variables, card/button conventions, Lucide icons, and responsive layout that stacks at narrow widths.
  - Implement the target dialog with amount input, `Set target`/`Edit target`, inline validation, and a clear selected period label. The dialog must not let the user edit currency or dates.

- [x] **5.3 Replace only the dashboard composition.** In `TripleWhaleDashboard.tsx`, remove the `DashboardOrderAnalytics` import and render and insert:
  `<SalesTargetCard selectedShopId={filters.selectedShopId} timezone={timezone} />`
  immediately after `ShopifyProductSalesTable` and before `AnalyticsCharts`. Leave `DashboardOrderAnalytics.tsx`, its API, and its tests intact.

- [x] **5.4 Update dashboard order tests.** Change the old order assertion to require `Total sales by product < Shopify sales target < Analytics charts`, assert that the dashboard markup no longer contains the Orders-by-listing panel, and retain all existing filter/KPI/chart assertions. Add a direct static presentation test for All shops and selected-store labels.

- [x] **5.5 Run the focused UI tests at desktop and narrow viewport markup assumptions.** If a CSS adjustment is needed, keep it limited to `.sales-target-card`/child selectors and verify `git diff --check`.

## Task 6: Verification and handoff

**Files:** No new files unless a test exposes a scoped defect in the implementation above.

- [x] **6.1 Run the new focused suite:**
  `pnpm exec vitest run src/lib/analytics/sales-target-period.test.ts src/lib/analytics/sales-target-amount.test.ts src/lib/analytics/sales-target-repository.test.ts src/lib/analytics/sales-target-progress.test.ts src/app/api/dashboard/sales-target/route.test.ts 'src/app/(authed)/dashboard/SalesTargetCard.test.tsx'`.

- [x] **6.2 Run regression tests for Shopify product sales, dashboard analytics, Orders-by-listing, and Triple Whale behavior.** Use the repository's existing focused test commands and include `src/lib/analytics/shopify-product-sales.test.ts`, `src/app/(authed)/dashboard/dashboard-analytics.test.tsx`, and the existing DashboardOrderAnalytics tests.

- [x] **6.3 Run schema/client verification:**
  `pnpm exec prisma validate && pnpm prisma generate`.

- [x] **6.4 Run the production build:**
  `pnpm run build`.
  Record any pre-existing Node engine or unrelated build warnings separately from feature failures.

- [x] **6.5 Run `git diff --check` and inspect `git status --short`.** Confirm only the target spec/plan, Prisma migration/schema, target domain/service/API/UI files, and narrowly scoped dashboard test/CSS edits are attributable to this feature. Do not stage, commit, push, migrate production, or deploy in this pass.
