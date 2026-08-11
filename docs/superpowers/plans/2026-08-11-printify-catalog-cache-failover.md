# Printify Catalog Cache and Bounded Failover Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Printify Catalog reads cache-first across stores, preserve shop-specific cost and availability, and perform at most one legitimate account failover when a Catalog refresh receives a 429.

**Architecture:** Store normalized blueprint/provider variants in one global JSON snapshot and store dummy-product cost/SKU/availability rows per internal Printify shop. Route every Catalog read through a stale-while-revalidate service guarded by a Redis lease and an 80-request rolling budget per account; durable BullMQ refresh jobs use the preferred store account first and one eligible alternate at most.

**Tech Stack:** TypeScript, Next.js 16.2 standalone runtime, Prisma 7.7/PostgreSQL, ioredis 5.10, BullMQ 5.76, Node test runner through `tsx --test`.

## Global Constraints

- Do not rotate accounts for product creation, uploads, publishing, orders, or shop-scoped resources.
- Do not make more than two external attempts for one Catalog refresh: preferred account plus one alternate.
- Reserve no more than 80 Catalog requests in any rolling 60-second window per Printify account.
- Global Catalog metadata is fresh for 24 hours, stale-while-revalidate through 30 days, and emergency-only after 30 days.
- Shop commercial data is fresh for 24 hours and may be reused stale for at most 7 days.
- Catalog requests include `show-out-of-stock=true`; stock filtering is applied from shop commercial data.
- Preserve existing unrelated dirty-worktree changes, especially the mailbox edits already present in `prisma/schema.prisma` and `start-worker.ts`.
- Use top-level static imports in all new TypeScript modules. Do not introduce a new `await import()` call.
- Do not deploy, restart PM2, refresh production caches, or call the live Printify API during implementation verification.

## File Structure

- Create `src/lib/printify/catalog-types.ts`: shared snapshot, freshness, refresh payload, and typed error contracts.
- Create `src/lib/printify/catalog-coordination.ts`: Redis lease, rolling budget, cooldown inspection, and last-used account keys.
- Create `src/lib/printify/catalog-account-pool.ts`: eligible account discovery and safe client creation without exposing tokens.
- Create `src/lib/printify/catalog-snapshot.ts`: normalize, hash, read, replace, and classify global snapshots.
- Create `src/lib/printify/catalog-refresh.ts`: bounded refresh and failover orchestration.
- Create `src/lib/printify/catalog-queue.ts`: BullMQ queue and deterministic refresh job IDs.
- Create `src/lib/printify/catalog-refresh-worker.ts`: durable refresh worker.
- Create `src/lib/printify/catalog-service.ts`: cache-first/stale-while-revalidate public read API.
- Create `src/lib/printify/catalog-variant-lookup.ts`: wizard variant-to-color mapping from a snapshot.
- Create focused `*.test.ts` files beside each module.
- Modify `prisma/schema.prisma` and create `prisma/migrations/20260811150000_printify_catalog_cache_v2/migration.sql` additively; do not remove the legacy table in this rollout.
- Modify `src/lib/printify/client.ts`, `account.ts`, `request-gate.ts`, and `variant-catalog.ts` for query support and shop-scoped commercial rows.
- Modify current callers in wizard, mockup worker, publish worker, and store APIs so direct Catalog calls cannot bypass the service.
- Modify `src/lib/queue/queue.ts`, `src/lib/mockup/printify-poll-worker.ts`, and `start-worker.ts` to run the durable refresh queue without adding a new dynamic import expression.

---

### Task 1: Add global snapshot and shop-scoped commercial tables

**Files:**
- Modify: `prisma/schema.prisma:187-230`
- Modify: `prisma/schema.prisma:1124-1140`
- Create: `prisma/migrations/20260811150000_printify_catalog_cache_v2/migration.sql`
- Create: `src/lib/printify/catalog-schema-source.test.ts`

**Interfaces:**
- Consumes: existing `PrintifyAccount`, `PrintifyShop`, and legacy `PrintifyVariantCache` models.
- Produces: Prisma models `PrintifyCatalogSnapshot` and `PrintifyShopVariantCache` used by Tasks 4, 7, and 8.

- [ ] **Step 1: Write the failing schema source test**

```ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
const migration = readFileSync(
  new URL("../../../prisma/migrations/20260811150000_printify_catalog_cache_v2/migration.sql", import.meta.url),
  "utf8",
);

test("catalog metadata is global while commercial data is scoped by Printify shop", () => {
  assert.match(schema, /model PrintifyCatalogSnapshot/);
  assert.match(schema, /@@id\(\[blueprintId, printProviderId, includeOutOfStock\]\)/);
  assert.match(schema, /model PrintifyShopVariantCache/);
  assert.match(schema, /@@id\(\[printifyShopId, blueprintId, printProviderId, variantId\]\)/);
  assert.match(migration, /HAVING COUNT\(DISTINCT ps\."id"\) = 1/);
  assert.doesNotMatch(migration, /DROP TABLE.*printify_variant_cache/i);
});
```

- [ ] **Step 2: Run the test and confirm it fails because the models and migration do not exist**

Run: `./node_modules/.bin/tsx --test src/lib/printify/catalog-schema-source.test.ts`

Expected: FAIL while reading the missing migration or matching `PrintifyCatalogSnapshot`.

- [ ] **Step 3: Add the Prisma models without disturbing the mailbox schema changes**

```prisma
model PrintifyCatalogSnapshot {
  blueprintId       Int      @map("blueprint_id")
  printProviderId   Int      @map("print_provider_id")
  includeOutOfStock Boolean  @default(true) @map("include_out_of_stock")
  variants          Json
  snapshotHash      String   @map("snapshot_hash")
  sourceAccountId   String?  @map("source_account_id")
  fetchedAt         DateTime @map("fetched_at")
  createdAt         DateTime @default(now()) @map("created_at")
  updatedAt         DateTime @updatedAt @map("updated_at")

  @@id([blueprintId, printProviderId, includeOutOfStock])
  @@index([fetchedAt])
  @@map("printify_catalog_snapshots")
}

model PrintifyShopVariantCache {
  printifyShopId  String   @map("printify_shop_id")
  blueprintId     Int      @map("blueprint_id")
  printProviderId Int      @map("print_provider_id")
  variantId       Int      @map("variant_id")
  sku             String?
  costCents       Int      @default(0) @map("cost_cents")
  isAvailable     Boolean  @default(true) @map("is_available")
  fetchedAt       DateTime @default(now()) @map("fetched_at")

  shop PrintifyShop @relation(fields: [printifyShopId], references: [id], onDelete: Cascade)

  @@id([printifyShopId, blueprintId, printProviderId, variantId])
  @@index([blueprintId, printProviderId])
  @@map("printify_shop_variant_cache")
}
```

Add `variantCache PrintifyShopVariantCache[]` to `PrintifyShop`.

- [ ] **Step 4: Write the additive SQL migration and deterministic backfill**

The migration must:

1. Create both tables and indexes with `IF NOT EXISTS`.
2. Backfill one `include_out_of_stock=true` global snapshot per legacy blueprint/provider using ordered JSON objects shaped as `{id,title,options,placeholders}`.
3. Backfill commercial rows only when exactly one connected internal Printify shop uses that blueprint/provider through `store_mockup_templates`.
4. Leave ambiguous rows only in `printify_variant_cache` for later rebuilding.

Use this complete shape for the two backfills (after creating the tables and indexes):

```sql
INSERT INTO "printify_catalog_snapshots" (
  "blueprint_id",
  "print_provider_id",
  "include_out_of_stock",
  "variants",
  "snapshot_hash",
  "source_account_id",
  "fetched_at",
  "created_at",
  "updated_at"
)
SELECT
  legacy."blueprint_id",
  legacy."print_provider_id",
  true,
  jsonb_agg(
    jsonb_build_object(
      'id', legacy."variant_id",
      'title', legacy."color_name" || ' / ' || legacy."size",
      'options', jsonb_build_object('color', legacy."color_name", 'size', legacy."size"),
      'placeholders', '[]'::jsonb
    )
    ORDER BY legacy."variant_id"
  ),
  md5(string_agg(
    legacy."variant_id"::text || ':' || legacy."color_name" || ':' || legacy."size",
    ',' ORDER BY legacy."variant_id"
  )),
  NULL,
  MIN(legacy."fetched_at"),
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "printify_variant_cache" legacy
GROUP BY legacy."blueprint_id", legacy."print_provider_id"
ON CONFLICT ("blueprint_id", "print_provider_id", "include_out_of_stock") DO NOTHING;

WITH candidate_shop AS (
  SELECT
    t."printify_blueprint_id" AS blueprint_id,
    t."printify_print_provider_id" AS print_provider_id,
    MIN(ps."id") AS printify_shop_id
  FROM "store_mockup_templates" t
  JOIN "stores" s ON s."id" = t."store_id"
  JOIN "printify_shops" ps ON ps."id" = s."printify_shop_id"
  WHERE ps."disconnected" = false
  GROUP BY t."printify_blueprint_id", t."printify_print_provider_id"
  HAVING COUNT(DISTINCT ps."id") = 1
)
INSERT INTO "printify_shop_variant_cache" (
  "printify_shop_id",
  "blueprint_id",
  "print_provider_id",
  "variant_id",
  "sku",
  "cost_cents",
  "is_available",
  "fetched_at"
)
SELECT
  candidate.printify_shop_id,
  legacy."blueprint_id",
  legacy."print_provider_id",
  legacy."variant_id",
  legacy."sku",
  legacy."cost_cents",
  legacy."is_available",
  legacy."fetched_at"
FROM "printify_variant_cache" legacy
JOIN candidate_shop candidate
  ON candidate.blueprint_id = legacy."blueprint_id"
 AND candidate.print_provider_id = legacy."print_provider_id"
ON CONFLICT ("printify_shop_id", "blueprint_id", "print_provider_id", "variant_id")
DO NOTHING;
```

- [ ] **Step 5: Validate schema and migration source tests**

Run:

```bash
pnpm exec prisma validate
./node_modules/.bin/tsx --test src/lib/printify/catalog-schema-source.test.ts
```

Expected: Prisma validates and the source test passes. Do not run migration deploy against production.

- [ ] **Step 6: Commit the isolated schema task**

```bash
git add prisma/schema.prisma prisma/migrations/20260811150000_printify_catalog_cache_v2/migration.sql src/lib/printify/catalog-schema-source.test.ts
git commit -m "feat: add scoped Printify catalog cache schema"
```

---

### Task 2: Add Catalog request options and shared contracts

**Files:**
- Create: `src/lib/printify/catalog-types.ts`
- Modify: `src/lib/printify/client.ts:242-248`
- Modify: `src/lib/printify/client.test.ts`

**Interfaces:**
- Produces: `CatalogSnapshotVariant`, `CatalogReadResult`, `CatalogRefreshPayload`, `CatalogUnavailableError`.
- Produces: `PrintifyClient.getBlueprintVariants(blueprintId, printProviderId, options?)` with `includeOutOfStock`.

- [ ] **Step 1: Write failing client and contract tests**

```ts
test("catalog variants request includes out-of-stock variants", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = (async (url) => {
    requestedUrl = String(url);
    return new Response(JSON.stringify({ variants: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    const client = new PrintifyClient("token");
    await client.getBlueprintVariants(706, 99, { includeOutOfStock: true });
    assert.match(requestedUrl, /show-out-of-stock=true/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
```

- [ ] **Step 2: Run the focused client test and verify the new signature fails**

Run: `./node_modules/.bin/tsx --test src/lib/printify/client.test.ts`

Expected: FAIL because the third argument is not supported and the query parameter is absent.

- [ ] **Step 3: Define exact shared contracts**

```ts
import type { Variant } from "./types";

export type CatalogSnapshotVariant = Variant;
export type CatalogFreshness = "fresh" | "stale" | "emergency-stale";

export interface CatalogReadResult {
  variants: CatalogSnapshotVariant[];
  freshness: CatalogFreshness;
  fetchedAt: Date;
  snapshotHash: string;
}

export interface CatalogRefreshPayload {
  blueprintId: number;
  printProviderId: number;
  includeOutOfStock: true;
  preferredAccountId: string | null;
}

export class CatalogUnavailableError extends Error {
  constructor(public readonly retryAt: Date | null) {
    super("Printify Catalog is temporarily unavailable and no cached snapshot exists.");
    this.name = "CatalogUnavailableError";
  }
}
```

- [ ] **Step 4: Add the optional query argument to the client**

```ts
async getBlueprintVariants(
  blueprintId: number,
  printProviderId: number,
  options: { includeOutOfStock?: boolean } = {},
): Promise<{ variants: Variant[] }> {
  const query = options.includeOutOfStock ? "?show-out-of-stock=true" : "";
  return this.request<{ variants: Variant[] }>(
    `/catalog/blueprints/${blueprintId}/print_providers/${printProviderId}/variants.json${query}`,
  );
}
```

- [ ] **Step 5: Run the focused test**

Run: `./node_modules/.bin/tsx --test src/lib/printify/client.test.ts`

Expected: PASS, including existing network retry tests.

- [ ] **Step 6: Commit**

```bash
git add src/lib/printify/catalog-types.ts src/lib/printify/client.ts src/lib/printify/client.test.ts
git commit -m "feat: add Printify catalog request contracts"
```

---

### Task 3: Implement Redis coordination and proactive Catalog budgeting

**Files:**
- Create: `src/lib/printify/catalog-coordination.ts`
- Create: `src/lib/printify/catalog-coordination.test.ts`
- Modify: `src/lib/printify/request-gate.ts`
- Modify: `src/lib/printify/request-gate.test.ts`

**Interfaces:**
- Produces: `acquireCatalogRefreshLease(input): Promise<CatalogRefreshLease | null>`.
- Produces: `reserveCatalogBudget(input): Promise<{allowed: boolean; retryAt: Date | null}>`.
- Produces: `readPrintifyCooldownState(accountId): Promise<{generalTtlMs: number; catalogTtlMs: number}>`.
- Produces: `readCatalogAccountLastUsed()` and `markCatalogAccountUsed()`.

- [ ] **Step 1: Write failing tests with an injectable Redis fake**

Cover:

```ts
test("rolling budget rejects request 81 inside sixty seconds", async () => {
  const redis = new FakeCatalogRedis();
  for (let index = 0; index < 80; index += 1) {
    assert.equal((await reserveCatalogBudget({ accountId: "a", nowMs: 1_000 + index, redis })).allowed, true);
  }
  const denied = await reserveCatalogBudget({ accountId: "a", nowMs: 20_000, redis });
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAt);
});

test("lease release is owner-safe", async () => {
  const first = await acquireCatalogRefreshLease({ blueprintId: 706, printProviderId: 99, redis });
  assert.ok(first);
  assert.equal(await acquireCatalogRefreshLease({ blueprintId: 706, printProviderId: 99, redis }), null);
  await first.release();
  assert.ok(await acquireCatalogRefreshLease({ blueprintId: 706, printProviderId: 99, redis }));
});
```

- [ ] **Step 2: Run and confirm missing module failure**

Run: `./node_modules/.bin/tsx --test src/lib/printify/catalog-coordination.test.ts`

Expected: FAIL because coordination functions do not exist.

- [ ] **Step 3: Implement owner-safe leases and a rolling-window Lua reservation**

Use keys:

```text
printify:catalog-refresh-lock:{blueprintId}:{printProviderId}:oos
printify:catalog-budget:{accountId}
printify:catalog-last-used:{accountId}
```

The budget Lua script must remove scores older than `nowMs - 60000`, reject at 80 members, add a UUID member, and expire the sorted set after 60 seconds. Return the earliest remaining score when denied so `retryAt` is deterministic.

- [ ] **Step 4: Export cooldown inspection without changing existing fail-open gate behavior**

```ts
export async function readPrintifyCooldownState(
  merchantAccountId: string,
  redis: Pick<Redis, "pttl" | "disconnect"> = createRedisClient(),
): Promise<{ generalTtlMs: number; catalogTtlMs: number }> {
  const [generalTtlMs, catalogTtlMs] = await Promise.all([
    redis.pttl(printifyCooldownKey(merchantAccountId, "general")),
    redis.pttl(printifyCooldownKey(merchantAccountId, "catalog")),
  ]);
  return { generalTtlMs: Math.max(0, generalTtlMs), catalogTtlMs: Math.max(0, catalogTtlMs) };
}
```

Ensure owned clients disconnect in `finally`; injected clients remain open.

- [ ] **Step 5: Run coordination and request-gate tests**

Run:

```bash
./node_modules/.bin/tsx --test src/lib/printify/catalog-coordination.test.ts
./node_modules/.bin/tsx --test src/lib/printify/request-gate.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/lib/printify/catalog-coordination.ts src/lib/printify/catalog-coordination.test.ts src/lib/printify/request-gate.ts src/lib/printify/request-gate.test.ts
git commit -m "feat: coordinate Printify catalog requests"
```

---

### Task 4: Implement snapshot normalization, hashing, and freshness

**Files:**
- Create: `src/lib/printify/catalog-snapshot.ts`
- Create: `src/lib/printify/catalog-snapshot.test.ts`

**Interfaces:**
- Consumes: `CatalogSnapshotVariant` from Task 2 and Prisma model from Task 1.
- Produces: `readCatalogSnapshot()`, `replaceCatalogSnapshot()`, `classifyCatalogSnapshot()`.

- [ ] **Step 1: Write failing pure tests**

```ts
test("normalization makes hashes stable across provider ordering", () => {
  const a = normalizeCatalogVariants([variant(2), variant(1)]);
  const b = normalizeCatalogVariants([variant(1), variant(2)]);
  assert.deepEqual(a, b);
  assert.equal(hashCatalogVariants(a), hashCatalogVariants(b));
});

test("freshness boundaries are exact", () => {
  const now = new Date("2026-08-11T08:00:00.000Z");
  assert.equal(classifyCatalogSnapshot(hoursBefore(now, 24), now), "fresh");
  assert.equal(classifyCatalogSnapshot(daysBefore(now, 30), now), "stale");
  assert.equal(classifyCatalogSnapshot(daysBefore(now, 31), now), "emergency-stale");
});
```

- [ ] **Step 2: Run and verify missing exports**

Run: `./node_modules/.bin/tsx --test src/lib/printify/catalog-snapshot.test.ts`

Expected: FAIL.

- [ ] **Step 3: Implement deterministic normalization with top-level Node import**

```ts
import { createHash } from "node:crypto";

export function normalizeCatalogVariants(variants: CatalogSnapshotVariant[]) {
  return variants
    .map((variant) => ({
      ...variant,
      options: Object.fromEntries(Object.entries(variant.options).sort(([a], [b]) => a.localeCompare(b))),
      placeholders: [...variant.placeholders].sort((a, b) => a.position.localeCompare(b.position)),
    }))
    .sort((a, b) => a.id - b.id);
}

export function hashCatalogVariants(variants: CatalogSnapshotVariant[]): string {
  return createHash("sha256").update(JSON.stringify(variants)).digest("hex");
}
```

`replaceCatalogSnapshot()` uses one Prisma `upsert`; no delete-then-insert gap is allowed for global snapshots.

- [ ] **Step 4: Run focused tests**

Run: `./node_modules/.bin/tsx --test src/lib/printify/catalog-snapshot.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/printify/catalog-snapshot.ts src/lib/printify/catalog-snapshot.test.ts
git commit -m "feat: persist normalized Printify catalog snapshots"
```

---

### Task 5: Add eligible account selection and bounded refresh failover

**Files:**
- Create: `src/lib/printify/catalog-account-pool.ts`
- Create: `src/lib/printify/catalog-account-pool.test.ts`
- Create: `src/lib/printify/catalog-refresh.ts`
- Create: `src/lib/printify/catalog-refresh.test.ts`
- Modify: `src/lib/printify/account.ts`

**Interfaces:**
- Produces: `getClientForPrintifyAccount(accountId)` returning `{client, merchantAccountId, close}`.
- Produces: `listEligibleCatalogAccounts(preferredAccountId)` ordered preferred then least-recently-used.
- Produces: `refreshCatalogSnapshot(payload, deps?)` returning `CatalogReadResult`.

- [ ] **Step 1: Write account selection tests**

```ts
test("preferred active non-cooling account is first", async () => {
  const result = await orderCatalogAccounts(
    [account("alternate", 100), account("preferred", 200)],
    { preferredAccountId: "preferred", cooldowns: noCooldowns },
  );
  assert.deepEqual(result.map((item) => item.id), ["preferred", "alternate"]);
});

test("inactive disconnected and cooling accounts are excluded", async () => {
  const result = await orderCatalogAccounts(candidates, { preferredAccountId: null, cooldowns });
  assert.deepEqual(result.map((item) => item.id), ["eligible"]);
});
```

- [ ] **Step 2: Write bounded failover tests**

```ts
test("429 tries one alternate and persists alternate snapshot", async () => {
  const calls: string[] = [];
  const result = await refreshCatalogSnapshot(payload, deps({
    accounts: ["preferred", "alternate", "third"],
    fetch: async (accountId) => {
      calls.push(accountId);
      if (accountId === "preferred") throw rateLimitError(120_000);
      return [variant(1)];
    },
  }));
  assert.deepEqual(calls, ["preferred", "alternate"]);
  assert.equal(result.variants.length, 1);
});

test("never makes a third external attempt", async () => {
  const calls: string[] = [];
  await assert.rejects(() => refreshCatalogSnapshot(payload, failingDeps(calls)), CatalogUnavailableError);
  assert.equal(calls.length, 2);
});
```

- [ ] **Step 3: Run and verify failures**

Run:

```bash
./node_modules/.bin/tsx --test src/lib/printify/catalog-account-pool.test.ts
./node_modules/.bin/tsx --test src/lib/printify/catalog-refresh.test.ts
```

Expected: FAIL because the modules are absent.

- [ ] **Step 4: Add safe arbitrary-account client creation**

Refactor the shared private construction logic in `account.ts`; retain `getClientForStore()` behavior and add:

```ts
export async function getClientForPrintifyAccount(accountId: string): Promise<{
  client: PrintifyClient;
  merchantAccountId: string;
  close(): void;
}>;
```

Only ACTIVE accounts are accepted. Never return or log decrypted API keys.

- [ ] **Step 5: Implement refresh orchestration**

The orchestrator must:

1. Acquire the blueprint/provider Redis lease.
2. Re-read the snapshot after acquiring the lease to avoid duplicate work.
3. Select at most two eligible accounts.
4. Reserve the 80/minute budget before each attempt.
5. Call `client.getBlueprintVariants(payload.blueprintId, payload.printProviderId, { includeOutOfStock: true })`.
6. Persist the normalized snapshot and source account.
7. On `PrintifyRateLimitError`, rely on the existing client hook to persist cooldown, then continue once.
8. Release every client and the lease in `finally` blocks.

- [ ] **Step 6: Run account and failover tests**

Run the two focused test files from Step 3.

Expected: PASS; assertions prove two-attempt maximum.

- [ ] **Step 7: Commit**

```bash
git add src/lib/printify/account.ts src/lib/printify/catalog-account-pool.ts src/lib/printify/catalog-account-pool.test.ts src/lib/printify/catalog-refresh.ts src/lib/printify/catalog-refresh.test.ts
git commit -m "feat: refresh Printify catalog with bounded failover"
```

---

### Task 6: Add durable stale-while-revalidate queue and cache-first service

**Files:**
- Create: `src/lib/printify/catalog-queue.ts`
- Create: `src/lib/printify/catalog-queue.test.ts`
- Create: `src/lib/printify/catalog-refresh-worker.ts`
- Create: `src/lib/printify/catalog-service.ts`
- Create: `src/lib/printify/catalog-service.test.ts`
- Modify: `src/lib/queue/queue.ts`
- Modify: `src/lib/mockup/printify-poll-worker.ts:1-35`
- Modify: `start-worker.ts:5-115`

**Interfaces:**
- Produces: `enqueueCatalogRefresh(payload)` with deterministic BullMQ deduplication.
- Produces: `startPrintifyCatalogRefreshWorker()`.
- Produces: `getCatalogVariants(input, deps?)` implementing fresh/stale/miss/emergency behavior.

- [ ] **Step 1: Write service behavior tests**

```ts
test("fresh snapshot performs zero external work", async () => {
  const result = await getCatalogVariants(input, deps({ snapshot: freshSnapshot }));
  assert.equal(result.freshness, "fresh");
  assert.equal(deps.enqueue.calls.length, 0);
  assert.equal(deps.refresh.calls.length, 0);
});

test("stale snapshot returns immediately and enqueues one refresh", async () => {
  const result = await getCatalogVariants(input, deps({ snapshot: staleSnapshot }));
  assert.equal(result.freshness, "stale");
  assert.deepEqual(deps.enqueue.calls, [expectedPayload]);
});

test("refresh failure returns emergency snapshot only after attempting refresh", async () => {
  const result = await getCatalogVariants(input, deps({ snapshot: emergencySnapshot, refreshError }));
  assert.equal(result.freshness, "emergency-stale");
});
```

- [ ] **Step 2: Write queue deduplication and startup source tests**

Assert the job ID is exactly:

```text
printify-catalog-706-99-oos
```

Assert `start-worker.ts` obtains `startPrintifyCatalogRefreshWorker` from the already existing `import("./src/lib/mockup/printify-poll-worker")` result. Do not add another `import()` expression. `printify-poll-worker.ts` statically re-exports the starter from `@/lib/printify/catalog-refresh-worker`.

- [ ] **Step 3: Run and verify failures**

Run:

```bash
./node_modules/.bin/tsx --test src/lib/printify/catalog-service.test.ts
./node_modules/.bin/tsx --test src/lib/printify/catalog-queue.test.ts
```

Expected: FAIL.

- [ ] **Step 4: Add the BullMQ queue and worker**

Use queue name `printify-catalog-refresh`, attempts `1`, `removeOnComplete: 100`, and `removeOnFail: 100`. Provider retry timing is controlled by cooldown metadata, so BullMQ must not blindly repeat a failed two-account refresh.

```ts
export async function enqueueCatalogRefresh(payload: CatalogRefreshPayload): Promise<void> {
  await getPrintifyCatalogRefreshQueue().add("refresh-printify-catalog", payload, {
    jobId: catalogRefreshJobId(payload),
  });
}
```

- [ ] **Step 5: Implement the cache-first public service**

```ts
export async function getCatalogVariants(input: {
  blueprintId: number;
  printProviderId: number;
  preferredAccountId: string | null;
}): Promise<CatalogReadResult>;
```

Fresh returns directly. Stale returns and enqueues. Miss refreshes synchronously. Emergency stale is returned only after synchronous refresh failure. Queue enqueue failure is logged but must not break a stale read.

- [ ] **Step 6: Wire worker startup and shutdown**

Add a `catalogRefreshWorker` closable, start it next to `printifyMockupPollWorker`, attach ready/error/failed logs, and close it on SIGINT/SIGTERM. Preserve all mailbox worker edits currently present.

- [ ] **Step 7: Run service, queue, and worker startup tests**

Run focused tests plus:

```bash
./node_modules/.bin/tsx --test src/lib/jobs/workers/publish-worker.test.ts
```

Expected: PASS and no new dynamic import expression.

- [ ] **Step 8: Commit**

```bash
git add src/lib/queue/queue.ts src/lib/mockup/printify-poll-worker.ts src/lib/printify/catalog-queue.ts src/lib/printify/catalog-queue.test.ts src/lib/printify/catalog-refresh-worker.ts src/lib/printify/catalog-service.ts src/lib/printify/catalog-service.test.ts start-worker.ts
git commit -m "feat: serve Printify catalog with stale revalidation"
```

---

### Task 7: Split and lock shop commercial cache refresh

**Files:**
- Modify: `src/lib/printify/account.ts:268-315`
- Modify: `src/lib/printify/variant-catalog.ts`
- Create: `src/lib/printify/variant-catalog.test.ts`
- Modify callers listed by `rg -n "ensureVariantCostCache\(" src`.

**Interfaces:**
- Extends `getClientForStore()` result with internal `printifyShopId`.
- Changes `ensureVariantCostCache()` input to `{client, printifyShopId, externalShopId, blueprintId, printProviderId, preferredAccountId, forceRefresh?}`.
- Continues producing `CachedVariant[]` so pricing and publish callers do not change their downstream contract.

- [ ] **Step 1: Write failing shop-isolation tests**

```ts
test("commercial rows are never reused across shops", async () => {
  const store = fakeStore({
    globalVariants: [catalogVariant(1, "Black", "S")],
    commercialRows: [commercialVariant("shop-a", 1, 500)],
  });
  const result = await ensureVariantCostCache(input({ printifyShopId: "shop-b" }), store.deps);
  assert.equal(store.createDummyProduct.calls.length, 1);
  assert.equal(result[0].costCents, 700);
});

test("fresh rows for the same shop avoid dummy products", async () => {
  const result = await ensureVariantCostCache(input({ printifyShopId: "shop-a" }), depsWithFreshRows);
  assert.equal(depsWithFreshRows.createDummyProduct.calls.length, 0);
  assert.equal(result[0].costCents, 500);
});
```

- [ ] **Step 2: Run and verify the old global cache behavior fails isolation**

Run: `./node_modules/.bin/tsx --test src/lib/printify/variant-catalog.test.ts`

Expected: FAIL because the current query lacks `printifyShopId`.

- [ ] **Step 3: Replace live Catalog fetch with the global service**

Inside the commercial refresh, call:

```ts
const catalog = await getCatalogVariants({
  blueprintId,
  printProviderId,
  preferredAccountId,
});
const catalogVariants = catalog.variants;
```

Do not call `client.getBlueprintVariants()` from `variant-catalog.ts`.

- [ ] **Step 4: Read/write only shop-scoped commercial rows**

Use the internal `printifyShopId` for Prisma keys and `externalShopId` only for Printify product endpoints. Acquire a distributed lease keyed by shop/blueprint/provider before creating the dummy image/product. After acquiring, re-read commercial rows to avoid duplicate dummy products.

- [ ] **Step 5: Update every caller explicitly**

Update:

- `src/app/api/stores/[id]/variant-cache/refresh/route.ts`
- `src/app/api/stores/[id]/template/route.ts`
- `src/app/api/stores/[id]/sizes/route.ts`
- `src/app/api/wizard/drafts/[id]/route.ts`
- `src/lib/publish/worker.ts`

Each caller passes both `printifyShopId` and `externalShopId`; no caller may infer the internal ID from the external numeric ID.

- [ ] **Step 6: Run shop-isolation and impacted route/source tests**

Run:

```bash
./node_modules/.bin/tsx --test src/lib/printify/variant-catalog.test.ts
rg -n "ensureVariantCostCache\(" src
```

Expected: tests pass and every call includes the new scoped arguments.

- [ ] **Step 7: Commit**

```bash
git add src/lib/printify/account.ts src/lib/printify/variant-catalog.ts src/lib/printify/variant-catalog.test.ts 'src/app/api/stores/[id]/variant-cache/refresh/route.ts' 'src/app/api/stores/[id]/template/route.ts' 'src/app/api/stores/[id]/sizes/route.ts' 'src/app/api/wizard/drafts/[id]/route.ts' src/lib/publish/worker.ts
git commit -m "feat: scope Printify variant costs by shop"
```

---

### Task 8: Route wizard and mockup color lookup through the snapshot

**Files:**
- Create: `src/lib/printify/catalog-variant-lookup.ts`
- Create: `src/lib/printify/catalog-variant-lookup.test.ts`
- Modify: `src/lib/mockup/generation.ts:1-260`
- Modify: `src/lib/mockup/printify-poll-worker.ts:60-90,578-630`
- Create: `src/lib/mockup/catalog-call-source.test.ts`

**Interfaces:**
- Produces: `buildVariantColorLookup(input)` without `client` or `externalShopId` arguments.
- Consumes: `getCatalogVariants()` and existing store-color matching rules.

- [ ] **Step 1: Write a failing behavior test**

```ts
test("variant color lookup filters a global snapshot by draft variants and colors", async () => {
  const lookup = await buildVariantColorLookup(
    { draftId: "draft-1", preferredAccountId: "account-1" },
    deps({ variants: [variant(1, "Black"), variant(2, "White")] }),
  );
  assert.deepEqual([...lookup], [[1, { colorName: "Black" }]]);
});
```

- [ ] **Step 2: Write source regression assertions**

```ts
assert.doesNotMatch(generationSource, /getBlueprintVariants/);
assert.doesNotMatch(pollWorkerSource, /getBlueprintVariants/);
assert.doesNotMatch(variantCatalogSource, /client\.getBlueprintVariants/);
assert.match(generationSource, /buildVariantColorLookup/);
```

- [ ] **Step 3: Run tests and verify they fail against direct calls**

Run:

```bash
./node_modules/.bin/tsx --test src/lib/printify/catalog-variant-lookup.test.ts
./node_modules/.bin/tsx --test src/lib/mockup/catalog-call-source.test.ts
```

Expected: FAIL.

- [ ] **Step 4: Move lookup responsibility into the Printify catalog module**

The new signature is:

```ts
export async function buildVariantColorLookup(input: {
  draftId: string;
  preferredAccountId: string | null;
}): Promise<Map<number, { colorName: string }>>;
```

Keep `variantMatchesColor()` with the lookup module. Load the draft/template/store colors there, then call `getCatalogVariants()` once through the cache service.

- [ ] **Step 5: Update generation and poll worker imports**

Import from `@/lib/printify/catalog-variant-lookup`. Remove the re-export from the mockup worker. `prepareMockupGeneration()` may still create a store client for non-Catalog product operations, but custom mockup preparation must not trigger an external Catalog request.

- [ ] **Step 6: Run focused wizard/mockup tests**

Run the two tests from Step 3 plus existing mockup generation and poll-worker tests discovered by:

```bash
rg --files src/lib/mockup | rg 'test\.ts$'
```

Expected: all focused tests pass.

- [ ] **Step 7: Commit**

```bash
git add src/lib/printify/catalog-variant-lookup.ts src/lib/printify/catalog-variant-lookup.test.ts src/lib/mockup/generation.ts src/lib/mockup/printify-poll-worker.ts src/lib/mockup/catalog-call-source.test.ts
git commit -m "fix: stop wizard from bypassing Printify catalog cache"
```

---

### Task 9: Add structured observability and end-to-end regression coverage

**Files:**
- Create: `src/lib/printify/catalog-observability.ts`
- Create: `src/lib/printify/catalog-observability.test.ts`
- Modify: `src/lib/printify/catalog-service.ts`
- Modify: `src/lib/printify/catalog-refresh.ts`
- Modify: `src/lib/printify/variant-catalog.ts`
- Create: `src/lib/printify/catalog-flow.test.ts`

**Interfaces:**
- Produces: `recordCatalogEvent(event)` with typed events and no secrets.
- Consumes the cache, refresh, account, and commercial interfaces from Tasks 3-8.

- [ ] **Step 1: Write a failing redaction and event-shape test**

```ts
test("catalog events contain diagnostic IDs but never credentials or product content", () => {
  const event = buildCatalogEvent({
    type: "refresh.failover",
    blueprintId: 706,
    printProviderId: 99,
    accountId: "account-1",
    retryAfterMs: 120_000,
  });
  assert.equal("apiKey" in event, false);
  assert.equal("title" in event, false);
  assert.equal(event.type, "refresh.failover");
});
```

- [ ] **Step 2: Add typed events**

Support exactly:

```text
cache.fresh_hit
cache.stale_hit
cache.miss
cache.emergency_stale
refresh.success
refresh.failure
refresh.failover
budget.denied
provider.rate_limited
commercial.refresh
```

Write one JSON object per event with blueprint, provider, account/shop IDs when applicable, freshness age, and retry metadata. Do not log variants, API tokens, listing content, or dummy product payloads.

- [ ] **Step 3: Write the flow regression test**

The test must model two stores sharing `706/99` and prove:

1. Store A cache miss performs one Catalog fetch.
2. Store B fresh read performs zero Catalog fetches.
3. Store A and B read distinct shop cost rows.
4. A provider 429 on refresh makes one alternate attempt.
5. Existing stale metadata remains available.

- [ ] **Step 4: Run the full Printify-focused test matrix**

Run:

```bash
./node_modules/.bin/tsx --test \
  src/lib/printify/client.test.ts \
  src/lib/printify/request-gate.test.ts \
  src/lib/printify/catalog-coordination.test.ts \
  src/lib/printify/catalog-snapshot.test.ts \
  src/lib/printify/catalog-account-pool.test.ts \
  src/lib/printify/catalog-refresh.test.ts \
  src/lib/printify/catalog-service.test.ts \
  src/lib/printify/catalog-queue.test.ts \
  src/lib/printify/catalog-variant-lookup.test.ts \
  src/lib/printify/variant-catalog.test.ts \
  src/lib/printify/catalog-observability.test.ts \
  src/lib/printify/catalog-flow.test.ts \
  src/lib/mockup/catalog-call-source.test.ts
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/printify/catalog-observability.ts src/lib/printify/catalog-observability.test.ts src/lib/printify/catalog-service.ts src/lib/printify/catalog-refresh.ts src/lib/printify/variant-catalog.ts src/lib/printify/catalog-flow.test.ts
git commit -m "test: cover Printify catalog cache failover"
```

---

### Task 10: Validate migration, build, and deployment handoff without touching production

**Files:**
- Modify only if verification finds a Printify-scoped defect.
- Do not modify PM2, production DB, Redis, store mappings, email, or listing data.

**Interfaces:**
- Consumes all prior task outputs.
- Produces a verified local branch ready for a separately authorized deployment.

- [ ] **Step 1: Confirm unrelated worktree changes remain isolated**

Run:

```bash
git status --short
git diff -- prisma/schema.prisma start-worker.ts
```

Expected: Printify changes are identifiable independently from the pre-existing mailbox changes. Do not stage unrelated files.

- [ ] **Step 2: Validate Prisma and regenerate the client locally**

Run:

```bash
pnpm exec prisma validate
pnpm exec prisma generate
```

Expected: both commands exit 0 using the repository's patched Prisma dependency.

- [ ] **Step 3: Run focused tests**

Run the complete command from Task 9 Step 4.

Expected: PASS.

- [ ] **Step 4: Run the production build**

Run: `pnpm run build`

Expected: Next.js standalone build exits 0.

- [ ] **Step 5: Run static diff verification**

Run:

```bash
git diff --check
git status --short
```

Expected: no whitespace errors; unrelated dirty files remain untouched and unstaged.

- [ ] **Step 6: Produce a read-only deployment checklist**

Report, without executing:

1. migration file to deploy,
2. required worker restart after deployment,
3. health checks for app and worker,
4. expected first cache read behavior,
5. SQL read queries proving global snapshot and shop-scoped rows,
6. rollback boundary: revert application commit while leaving additive tables intact.

- [ ] **Step 7: Keep verification fixes inside their owning task**

If verification finds a defect, return to the task that owns that file, add a failing regression test there, fix it, rerun that task's focused tests, and commit the exact files listed by that task. If no defect is found, do not create an empty verification commit.

## Execution Notes

- Create an isolated implementation worktree before Task 1 because the current checkout contains unrelated mailbox and Prisma changes.
- Reconcile the existing mailbox additions in `prisma/schema.prisma` and `start-worker.ts` rather than discarding them; the implementation branch must be based on the same commit and receive only Printify hunks.
- Do not run live API probes to compare merchant accounts. Unit tests use injected clients, and production validation is a separately authorized read-only step after deployment.
- Do not remove `printify_variant_cache` in this release. Removing it requires a later migration after all production snapshots and per-shop commercial rows have been verified.
