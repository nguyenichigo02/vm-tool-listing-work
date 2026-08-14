# Triple Whale Profit and Cost Correction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the dashboard match Triple Whale Profile semantics by reading one-day Net Profit from `totalNetProfit.values.current`, defining Expected Cost as `COGS + Shipping`, and reconciling every stored daily row against a fresh Triple Whale full backfill without conflating it with actual auto-fulfill cost.

**Architecture:** Keep the existing provider-date mapping and BullMQ synchronization flow unchanged. Correct only the Triple Whale financial conversion boundary in `client.ts`: one-day Net Profit uses the provider aggregate while multi-day history continues to use daily chart points, and Expected Cost is derived only from provider COGS plus Shipping for both response formats. After deploying that parser, run one explicit dry-run-first full reconciliation command that re-fetches every metric for every shop from the earlier of its configured `syncFromDate` and earliest persisted daily-stat date through tenant-local Today. Reuse 31-day chunks and the existing rate-limited `syncStoreRange` upsert path, processing shops and chunks sequentially; leave the separate InkHub actual-cost subsystem unchanged.

**Tech Stack:** TypeScript, Next.js 16, Prisma 7/PostgreSQL, Vitest, BullMQ, Triple Whale `summary-page/get-data`.

## Global Constraints

- Preserve the existing `Etc/GMT+7` date mapping: provider Today maps to local Yesterday and provider `today + 1` maps to local Today.
- Do not change `todayHour`; keep `TRIPLE_WHALE_FULL_DAY_HOUR = 25`.
- Net Profit for a one-day provider response must prefer `totalNetProfit.values.current`; chart summation is only a fallback when the aggregate is absent.
- Multi-day historical responses must continue to use `charts.current[index]` for each calendar date.
- The Triple Whale KPI remains labeled `Expected Cost` and equals provider `COGS + Shipping`; never add Ads, Payment Gateways, or `totalInventoryCost`.
- Keep the persisted/API property name `totalCost` to avoid a schema/API rename; only correct its semantics.
- Do not rename the KPI to `Cost` or `Actual Cost`.
- Do not replace or blend Expected Cost with InkHub actual cost. Actual cost remains sourced from `Order.actualTotalCost` only when `actualCostStatus = "READY"`; its components may include fulfillment, shipping, tax, and other provider charges.
- The reconciliation must source COGS, Shipping, Profit, Revenue, Ads, and Orders from a fresh Triple Whale response; do not repair Cost from stale database columns in a separate migration.
- The full reconciliation must start at the earlier of each credential's `syncFromDate` and its oldest persisted daily-stat date, then continue through tenant-local Today; the existing trailing-only Sync All behavior is not sufficient.
- Split the one operator-triggered reconciliation run into existing 31-day provider requests and process all shops/chunks sequentially so the shared request gate remains effective.
- Production reconciliation, deploy, restart, and queue actions require separate authorization. Plan preparation and local tests do not authorize those actions.
- Preserve all unrelated dirty-worktree changes and stage only files from this plan.

---

## Impact Assessment

- **Yesterday is affected:** `syncStoreRange` fetches provider Today as a one-day request and remaps it to local Yesterday. That request enters the faulty `dayCount === 1` chart-summing branch.
- **Today is affected:** provider `today + 1` is also fetched as a one-day request and remapped to local Today.
- **Persisted Profit provenance is not safely distinguishable:** any row originally produced by a one-day request may contain a chart sum instead of the Profile aggregate, and the stored row does not record which parser path produced it.
- **All persisted Cost rows are affected:** the current formula always stores `Payment Gateways + Shipping + Ads + COGS`, regardless of whether the request is historical or trailing.
- **Completed multi-day historical Profit keeps the same parser semantics:** it continues to use one daily chart point per date. The backfill still re-fetches the complete per-shop range because that is the only deterministic way to replace every potentially one-day-derived row.
- **The full reconciliation updates all stored metrics:** `syncStoreRange` upserts the complete provider record, so Revenue, Orders, Ads, COGS, and Shipping can also change if Triple Whale has retroactively corrected historical data.
- **Actual auto-fulfill cost is unaffected:** InkHub already persists `actualFulfillmentCost`, `actualShippingCost`, `actualTaxCost`, `actualOtherCost`, `actualTotalCost`, and READY/PENDING coverage separately. Its component and API still exist, but the Sales Target work removed `DashboardOrderAnalytics` from the dashboard composition. Restoring Actual Cost visibly is a separate UI scope, not part of this Triple Whale correction.

### Task 1: Correct one-day Profit and Cost parsing

**Files:**
- Modify: `src/lib/triple-whale/client.ts`
- Modify: `src/lib/triple-whale/client.test.ts`

**Interfaces:**
- Consumes: Triple Whale `TWMetric.values.current` and `TWMetric.charts.current`.
- Produces: `fetchSummaryData(...): Promise<TWDailyRecord[]>` with one-day aggregate Profit and `totalCost = cogs + shipping`.

- [ ] **Step 1: Replace the existing one-day fixture with a production-shaped failing regression test**

Use distinct aggregate and chart values so the test proves which source wins:

```ts
it("uses Profile aggregate profit and COGS plus Shipping for one day", async () => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          metrics: [
            metric("totalSales", 1710.46, [84.07, 130.86, 1495.53]),
            metric("totalNetProfit", 608, [210, 240, 274.27]),
            metric("totalOrders", 27, [5, 10, 12]),
            metric("totalPaymentGatewayCosts", 35.59, [10, 10, 15.59]),
            metric("totalShippingCosts", 185.13, [60, 60, 65.13]),
            metric("blendedAds", 331.19, [100, 100, 131.19]),
            metric("totalProductCosts", 545.77, [180, 180, 185.77]),
          ],
        }),
        { status: 200 },
      ),
  );

  await expect(
    fetchSummaryData({
      apiKey: "secret",
      shopDomain: "mc.myshopify.com",
      startDate: "2026-08-13",
      endDate: "2026-08-13",
      todayHour: 25,
    }),
  ).resolves.toEqual([
    expect.objectContaining({
      date: "2026-08-13",
      orderRevenue: 1710.46,
      netProfit: 608,
      netMargin: 608 / 1710.46,
      orders: 27,
      cogs: 545.77,
      shipping: 185.13,
      totalCost: 730.9,
    }),
  ]);
});
```

Add this local fixture helper and keep the existing request-body and rate-limit tests:

```ts
function metric(metricId: string, current: number, chartValues: number[]) {
  return {
    id: metricId,
    title: metricId,
    metricId,
    services: [],
    type: "currency",
    delta: 0,
    values: { current, previous: 0 },
    charts: {
      current: chartValues.map((y, x) => ({ x, y })),
      previous: [],
    },
  };
}
```

- [ ] **Step 2: Add a failing multi-day regression test**

The test must prove that historical daily rows still use chart points even though `values.current` contains the range aggregate:

```ts
expect(records).toEqual([
  expect.objectContaining({ date: "2026-08-10", netProfit: 40, totalCost: 30 }),
  expect.objectContaining({ date: "2026-08-11", netProfit: 60, totalCost: 45 }),
]);
```

Use Net Profit chart values `[40, 60]`, COGS `[20, 30]`, Shipping `[10, 15]`, and intentionally different range-level `values.current` totals.

- [ ] **Step 3: Run the focused client test and confirm both regressions fail**

Run:

```bash
pnpm exec vitest run src/lib/triple-whale/client.test.ts
```

Expected: the one-day test reports chart-summed Profit and the old four-component Cost; the multi-day test continues to pass.

- [ ] **Step 4: Implement the minimal parser correction**

Add an aggregate helper that distinguishes an absent value from a legitimate zero:

```ts
function aggregateValue(metric: TWMetric | undefined): number | null {
  const current = metric?.values?.current;
  return current == null ? null : toNumber(current);
}
```

In `metricsToRecords`, preserve `chartValue` for every existing metric except one-day Net Profit:

```ts
const netProfitMetric = byMetric.totalNetProfit;
const netProfit =
  days.length === 1
    ? aggregateValue(netProfitMetric) ?? chartValue(netProfitMetric, index, days.length)
    : chartValue(netProfitMetric, index, days.length);
```

Replace the Cost formula with:

```ts
const totalCost = cogs + shipping;
```

In `normalizeRecord`, read `cogs` and `shipping` first and also set `totalCost = cogs + shipping`. Do not use `raw.cost`, `raw.totalCost`, Ads, Payment Gateways, or `totalInventoryCost` as Cost.

- [ ] **Step 5: Run the focused client test and confirm it passes**

Run:

```bash
pnpm exec vitest run src/lib/triple-whale/client.test.ts
```

Expected: all client tests pass; the MC-shaped regression returns Profit `608` and Cost `730.90`.

- [ ] **Step 6: Commit the parser correction**

```bash
git add src/lib/triple-whale/client.ts src/lib/triple-whale/client.test.ts
git commit -m "fix: align Triple Whale profit and cost metrics"
```

### Task 2: Lock Today/Yesterday behavior and preserve Expected Cost terminology

**Files:**
- Modify: `src/lib/triple-whale/sync.test.ts`
- Modify: `src/app/(authed)/dashboard/dashboard-analytics.test.tsx`

**Interfaces:**
- Consumes: corrected `TWDailyRecord.netProfit` and `TWDailyRecord.totalCost` from Task 1.
- Produces: regression coverage proving both trailing dates are refreshed and the Triple Whale KPI remains explicitly distinguished from actual auto-fulfill cost.

- [ ] **Step 1: Correct all sync fixtures to obey the new Cost invariant**

For every `TWDailyRecord` fixture in `sync.test.ts`, set:

```ts
totalCost: cogs + shipping
```

For example, a fixture with `cogs: 1` and `shipping: 1` must use `totalCost: 2`, regardless of Ads or Payment Gateways.

- [ ] **Step 2: Add a Yesterday persistence assertion**

Extend `refreshes yesterday from the provider today period before refreshing today` so the first mocked provider record contains:

```ts
netProfit: 608,
cogs: 545.77,
shipping: 185.13,
totalCost: 730.9,
```

Assert the first upsert maps that exact record to local Yesterday. This prevents a future date-mapping refactor from silently bypassing the corrected values.

- [ ] **Step 3: Preserve the Expected Cost KPI label**

Keep the existing `METRIC_CARDS` entry unchanged:

```ts
{ key: "totalCost", label: "Expected Cost", currency: true }
```

Retain this dashboard source-contract assertion:

```ts
expect(markup).toContain("Expected Cost");
```

Do not change this card to `Cost` or `Actual Cost`. The actual InkHub cost contract belongs to `DashboardOrderAnalytics` and `/api/dashboard/order-analytics`, not the Triple Whale metric card.

- [ ] **Step 4: Run focused sync and dashboard tests**

Run:

```bash
pnpm exec vitest run src/lib/triple-whale/sync.test.ts 'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
```

Expected: all focused tests pass and the Yesterday test proves corrected values are stored under the remapped local date.

- [ ] **Step 5: Commit the trailing-date and UI contracts**

```bash
git add src/lib/triple-whale/sync.test.ts 'src/app/(authed)/dashboard/dashboard-analytics.test.tsx'
git commit -m "test: protect Triple Whale trailing financial metrics"
```

### Task 3: Provide one controlled full Triple Whale reconciliation run

**Files:**
- Create: `src/lib/triple-whale/repair.ts`
- Create: `src/lib/triple-whale/repair.test.ts`
- Create: `scripts/resync-triple-whale-financials.ts`
- Modify: `package.json`

**Interfaces:**
- Consumes: Triple Whale credentials, fresh provider responses, and corrected `syncStoreRange` behavior.
- Produces: one explicit dry-run-first command that re-fetches and upserts every metric for every credential across its complete stored/configured range through tenant-local Today, including corrected Profit and `totalCost`.

- [ ] **Step 1: Add a dry-run-first full reconciliation script**

Create `src/lib/triple-whale/repair.ts` with these interfaces:

```ts
export interface TripleWhaleRepairOptions {
  tenantId: string;
  to: string;
  allRecords: boolean;
  apply: boolean;
}

export interface TripleWhaleRepairShopPlan {
  credentialId: string;
  customName: string;
  shopDomain: string;
  from: string;
  to: string;
  chunks: number;
}

export interface TripleWhaleRepairDependencies {
  listCredentials(tenantId: string): Promise<
    Array<{
      id: string;
      customName: string;
      shopDomain: string;
      syncFromDate: string;
      earliestStoredDate: string | null;
    }>
  >;
  syncRange(input: { credentialId: string; from: string; to: string }): Promise<void>;
}

export function parseTripleWhaleRepairOptions(args: string[]): TripleWhaleRepairOptions;
export async function runTripleWhaleRepair(
  options: TripleWhaleRepairOptions,
  dependencies: TripleWhaleRepairDependencies,
): Promise<{
  shops: TripleWhaleRepairShopPlan[];
  totalChunks: number;
  applied: boolean;
}>;
```

Create `scripts/resync-triple-whale-financials.ts` as the thin executable adapter with top-level static imports from `@/lib/db`, `@/lib/triple-whale/repair`, and `@/lib/triple-whale/sync`. Require all of these arguments:

```text
--tenant-id TENANT_ID
--to YYYY-MM-DD
--all-records
```

`--all-records` is an explicit safety acknowledgement for the broad reconciliation and is required. Default behavior is dry-run: query the matching credentials with `dailyStats: { orderBy: { date: "asc" }, take: 1, select: { date: true } }`, map that first row to `earliestStoredDate`, compute `from = min(syncFromDate, earliestStoredDate ?? syncFromDate)`, and print only shop name/domain, computed range, 31-day chunk count, and total shops/chunks. The script must not call `syncStoreRange` unless `--apply` is present.

Import and reuse `chunkDateRange` from `@/lib/triple-whale/backfill`. Apply behavior must process both credentials and their chunks sequentially:

```ts
for (const credential of credentials) {
  const from =
    credential.earliestStoredDate && credential.earliestStoredDate < credential.syncFromDate
      ? credential.earliestStoredDate
      : credential.syncFromDate;
  const range = { from, to: options.to };
  for (const chunk of chunkDateRange(range, 31)) {
    await syncStoreRange({
      credentialId: credential.id,
      from: chunk.from,
      to: chunk.to,
    });
  }
}
```

Validate every computed `from <= to`, reject unknown flags, never print API keys or encrypted credential bytes, disconnect Prisma in `finally`, and exit non-zero on the first failed chunk so the operator knows the reconciliation is incomplete. Do not use the queue-based trailing Sync All action because it only refreshes Today and Yesterday. Do not issue any direct `UPDATE triple_whale_daily_stats`; every corrected row must come through the fresh provider response and normal upsert.

- [ ] **Step 2: Add reconciliation command regression tests**

Create `repair.test.ts` with at least these cases:

```ts
it("does not sync any shop during dry-run", async () => {
  const syncRange = vi.fn();
  const result = await runTripleWhaleRepair(
    { tenantId: "tenant-1", to: "2026-08-14", allRecords: true, apply: false },
    {
      listCredentials: async () => [
        {
          id: "mc",
          customName: "MC",
          shopDomain: "mc.myshopify.com",
          syncFromDate: "2026-05-09",
          earliestStoredDate: "2026-05-01",
        },
      ],
      syncRange,
    },
  );

  expect(syncRange).not.toHaveBeenCalled();
  expect(result).toEqual({
    shops: [
      {
        credentialId: "mc",
        customName: "MC",
        shopDomain: "mc.myshopify.com",
        from: "2026-05-01",
        to: "2026-08-14",
        chunks: 4,
      },
    ],
    totalChunks: 4,
    applied: false,
  });
});
```

Add the sequential apply contract:

```ts
it("applies every shop and 31-day chunk sequentially", async () => {
  const calls: Array<{ credentialId: string; from: string; to: string }> = [];
  await runTripleWhaleRepair(
    { tenantId: "tenant-1", to: "2026-07-15", allRecords: true, apply: true },
    {
      listCredentials: async () => [
        {
          id: "mc",
          customName: "MC",
          shopDomain: "mc.myshopify.com",
          syncFromDate: "2026-06-01",
          earliestStoredDate: null,
        },
        {
          id: "tm",
          customName: "TM",
          shopDomain: "tm.myshopify.com",
          syncFromDate: "2026-07-10",
          earliestStoredDate: "2026-07-10",
        },
      ],
      syncRange: async (input) => {
        calls.push(input);
      },
    },
  );

  expect(calls).toEqual([
    { credentialId: "mc", from: "2026-06-01", to: "2026-07-01" },
    { credentialId: "mc", from: "2026-07-02", to: "2026-07-15" },
    { credentialId: "tm", from: "2026-07-10", to: "2026-07-15" },
  ]);
});
```

Define and test these exact parser errors:

```ts
expect(() => parseTripleWhaleRepairOptions([])).toThrow(
  "Missing required --tenant-id, --to, or --all-records",
);
expect(() =>
  parseTripleWhaleRepairOptions([
    "--tenant-id", "tenant-1", "--to", "08/14/2026", "--all-records",
  ]),
).toThrow("Dates must use YYYY-MM-DD");
expect(() =>
  parseTripleWhaleRepairOptions([
    "--tenant-id", "tenant-1", "--to", "2026-08-14", "--all-records", "--bogus",
  ]),
).toThrow("Unknown argument: --bogus");
```

Also test that `runTripleWhaleRepair` rejects a credential whose computed start date is after `to` with the exact error `Credential repair start date must be on or before to` before calling `syncRange`.

- [ ] **Step 3: Register the reconciliation command**

Add:

```json
"triple-whale:repair-financials": "tsx scripts/resync-triple-whale-financials.ts"
```

to `package.json` scripts.

- [ ] **Step 4: Verify the dry-run contract**

Run the pure repair tests without a database or provider credential:

```bash
pnpm exec vitest run src/lib/triple-whale/repair.test.ts
```

Expected: all tests pass, and the dry-run test proves no provider request, queue job, credential update, or daily-stat upsert can occur.

- [ ] **Step 5: Validate the reconciliation script statically**

Run:

```bash
pnpm exec prisma validate
pnpm exec biome check scripts/resync-triple-whale-financials.ts src/lib/triple-whale/repair.ts src/lib/triple-whale/repair.test.ts src/lib/triple-whale/client.ts src/lib/triple-whale/client.test.ts src/lib/triple-whale/sync.test.ts
git diff --check
```

Expected: all commands pass.

- [ ] **Step 6: Commit the reconciliation tooling**

```bash
git add src/lib/triple-whale/repair.ts src/lib/triple-whale/repair.test.ts scripts/resync-triple-whale-financials.ts package.json
git commit -m "fix: reconcile stored Triple Whale financial metrics"
```

### Task 4: Full verification and authorized production rollout

**Files:**
- Verify only: all files from Tasks 1-3

**Interfaces:**
- Consumes: corrected parser, trailing-date contracts, and reconciliation script.
- Produces: evidence that local behavior, persisted rows, Today, and Yesterday match Triple Whale Profile semantics.

- [ ] **Step 1: Run the full Triple Whale test boundary**

```bash
pnpm exec vitest run src/lib/triple-whale 'src/app/(authed)/dashboard/dashboard-analytics.test.tsx' src/app/api/triple-whale
```

Expected: all Triple Whale client, sync, analytics, API, and dashboard tests pass.

- [ ] **Step 2: Run build and repository checks**

```bash
pnpm run build
git diff --check
git status --short
```

Expected: build succeeds, no whitespace errors exist, and only task-scoped files are staged for this change.

- [ ] **Step 3: Review exact task diff before any push**

```bash
git diff --cached -- src/lib/triple-whale/client.ts src/lib/triple-whale/client.test.ts src/lib/triple-whale/sync.test.ts src/lib/triple-whale/repair.ts src/lib/triple-whale/repair.test.ts 'src/app/(authed)/dashboard/dashboard-analytics.test.tsx' scripts/resync-triple-whale-financials.ts package.json
```

Expected: no unrelated mailbox, POD, design, or workspace changes are included.

- [ ] **Step 4: Stop for explicit production-write authorization**

Before deploy, restart, queueing, or reconciliation, report the validated commit SHA and request authorization. Do not infer authorization from approval of this plan.

- [ ] **Step 5: After authorization, deploy the validated commit**

Use the repository's normal deployment workflow. Confirm the live commit equals the validated SHA before continuing.

- [ ] **Step 6: Dry-run the one full Triple Whale reconciliation**

Resolve the single production tenant and tenant-local Today, then require the explicit all-records acknowledgement:

```bash
tw_tenant_count="$(docker exec mockupai-postgres psql -U mockupai -d mockupai -X -At -c 'SELECT count(DISTINCT tenant_id) FROM triple_whale_credentials')"
test "$tw_tenant_count" -eq 1
tw_tenant_id="$(docker exec mockupai-postgres psql -U mockupai -d mockupai -X -At -c 'SELECT tenant_id FROM triple_whale_credentials GROUP BY tenant_id ORDER BY tenant_id LIMIT 1')"
tw_local_today="$(TZ='Etc/GMT+7' date +%F)"
pnpm run triple-whale:repair-financials -- --tenant-id "$tw_tenant_id" --to "$tw_local_today" --all-records
```

Expected: all seven Triple Whale shops are listed with the earlier of `syncFromDate` and their oldest stored date, the common end date, and 31-day chunk count. No provider calls or database writes occur. Save this output as the exact scope for the one apply run.

- [ ] **Step 7: After separate confirmation, apply the full reconciliation once**

```bash
pnpm run triple-whale:repair-financials -- --tenant-id "$tw_tenant_id" --to "$tw_local_today" --all-records --apply
```

Expected: this single operator command makes multiple sequential provider requests internally. Every shop runs from the earlier of its `syncFromDate` and oldest stored date through tenant-local Today in 31-day chunks through `syncStoreRange`; each returned row is upserted once per chunk with fresh Triple Whale Revenue, Orders, Ads, COGS, Shipping, Profit, and corrected Cost. Request-gate/rate-limit behavior remains active.

- [ ] **Step 8: Verify live MC Today and Yesterday without triggering another sync**

Read provider and PostgreSQL values for MC and compare these exact invariants for both local dates:

```text
db.net_profit == provider.totalNetProfit.values.current
db.total_cost == db.cogs + db.shipping
db.total_cost excludes blended_ad_spend and payment_gateways
```

Also compare Revenue, Orders, Ads, COGS, and Shipping to ensure the repair did not regress the existing trailing-date mapping.

Run an all-row invariant check after the command and require zero mismatches:

```sql
SELECT count(*) AS invalid_cost_rows
FROM "triple_whale_daily_stats"
WHERE "total_cost" IS DISTINCT FROM "cogs" + "shipping";
```

Expected: `invalid_cost_rows = 0`. This query is verification only; it must not update any row.

- [ ] **Step 9: Report rollout boundaries**

Report separately: source commit, deployed commit, the single reconciliation command, each shop's full range and chunk completion, all-row Cost invariant result, MC Today comparison, MC Yesterday comparison, and any rate-limited or failed chunk. Do not describe an interrupted run as complete.

## Self-Review Results

- Spec coverage: one-day Profile Profit, Expected Cost definition and label, separation from InkHub actual cost, Today, Yesterday, fresh-provider correction of all persisted Triple Whale metrics, one full per-shop reconciliation run, tests, and authorized rollout are all covered.
- Placeholder scan: no `TBD`, `TODO`, deferred implementation language, or unresolved operator value remains.
- Type consistency: the existing `TWDailyRecord.totalCost`, `syncStoreRange`, and `totalNetProfit` names remain unchanged across all tasks.
