# Printify Catalog Cache and Bounded Failover Design

## Goal

Prevent wizard and publish workflows from consuming Printify Catalog quota on normal requests while preserving correct shop-specific cost and availability data. A Printify 429 must degrade to cached catalog data whenever a usable snapshot exists.

## Current Problem

- `buildVariantColorLookup()` calls `GET /catalog/blueprints/{blueprintId}/print_providers/{printProviderId}/variants.json` during every mockup batch, even when the seven-day `printify_variant_cache` is fresh.
- Catalog metadata is global for a blueprint and print-provider pair, but the existing cache mixes that metadata with `cost`, `sku`, and `isAvailable` values obtained by creating a dummy product in one specific Printify shop.
- The in-memory `inFlightCache` prevents duplicate refreshes only inside one Node process. It does not coordinate the web process and worker process.
- The current request gate reacts after a 429 but does not proactively budget Catalog calls.

## Decisions

1. Catalog reads are cache-first. User-facing wizard requests do not synchronously refresh a usable stale snapshot.
2. Global catalog metadata and shop-derived commercial data are stored separately.
3. Catalog refreshes use one preferred active Printify account. A 429 permits at most one failover attempt using another legitimate active account that is not cooling down.
4. Account rotation is not used on every request and is not used for unbounded rate-limit bypass.
5. A Redis distributed lock and per-account Catalog budget coordinate all web and worker processes.
6. Catalog refresh requests include out-of-stock variants so temporary stock changes do not remove colors or sizes from wizard configuration. Availability remains a separate shop-scoped concern.

## Data Model

### Global catalog metadata

Create a catalog snapshot keyed by:

```text
blueprintId + printProviderId + includeOutOfStock
```

The snapshot stores the raw normalized variant metadata needed by all stores:

- variant ID
- title
- color and size option values
- placeholders and available print areas
- snapshot hash
- fetched timestamp
- source Printify account ID for diagnostics only

This data is not keyed by store or merchant account.

### Shop commercial cache

Scope commercial values by internal `printifyShopId`:

```text
printifyShopId + blueprintId + printProviderId + variantId
```

Store:

- cost
- SKU
- availability
- fetched timestamp

These values come from a dummy product created in a concrete shop and must not be shared across unrelated shops.

The existing `printify_variant_cache` data is migrated without deleting user data. Its catalog fields seed the global snapshot, while its commercial fields are associated only with the shop that originally built the cache when that source can be identified. Unattributable commercial data expires naturally and is rebuilt on demand.

## Read Flow

All callers use a single catalog service instead of calling `PrintifyClient.getBlueprintVariants()` directly.

1. Read the global snapshot.
2. If its age is at most 24 hours, return it as fresh.
3. If it is older than 24 hours but no older than 30 days, return it immediately as stale and enqueue one background refresh.
4. If no usable snapshot exists, acquire the Redis refresh lock and perform a synchronous refresh.
5. Concurrent callers that do not own the lock re-read the cache briefly; they do not start another Printify request.
6. A snapshot older than 30 days is used only as an explicit emergency fallback after refresh failure, and the response is marked stale for observability.

Wizard color lookup uses only global catalog metadata. Size pricing combines the global variant list with commercial rows for the current Printify shop.

## Refresh and Account Selection

Refresh account candidates must be:

- active
- connected to at least one non-disconnected Printify shop
- outside both general and Catalog cooldowns

Selection order is deterministic: preferred account first, then the least recently used eligible account. The selected account ID is recorded in refresh diagnostics.

Before sending a Catalog request, Redis reserves one token from a per-account rolling budget capped at 80 requests per minute. This leaves headroom below Printify's documented 100 Catalog requests per minute.

On success, normalize and atomically replace the global snapshot.

On 429:

1. Persist the provider's `Retry-After` cooldown for the failing account.
2. If another eligible account exists, try it once.
3. Do not make a third external attempt.
4. Serve stale data when available; otherwise return a typed temporary-unavailable error with retry time.

Non-429 failures do not trigger account rotation unless they are explicitly classified as account authentication or connectivity failures. Invalid credentials mark only that account unavailable.

## Commercial Cache Refresh

Commercial data refresh remains bound to the target store's linked Printify shop. It never rotates to another account or shop because dummy-product cost and availability may be shop-specific.

- Fresh lifetime: 24 hours.
- Stale fallback: up to 7 days for display and planning.
- Publishing revalidates commercial data when correctness requires it.
- Dummy products are always deleted in a `finally` block as they are today.
- A distributed lock is keyed by shop, blueprint, and provider to prevent duplicate dummy products.

## Failure Behavior

- Fresh cache: no Printify call.
- Stale global cache: wizard remains usable and refresh runs in background.
- All Catalog accounts cooling down: stale cache is returned and the earliest retry time is logged.
- No cache and all accounts unavailable: return a clear temporary Catalog error; do not create mockup jobs with incomplete variant data.
- Commercial cache unavailable: do not substitute cost from another shop. Use an explicitly stale row from the same shop or block the price-sensitive action.

## Observability

Record counters without API keys or product content:

- Catalog cache hit: fresh, stale, miss, emergency stale
- Refresh success/failure by source account
- Failover count and reason
- Requests reserved and rejected by the local budget
- Provider 429 count and `Retry-After`
- Commercial cache refresh by shop

Structured logs include blueprint, provider, account ID, shop ID when applicable, snapshot age, and request category.

## Verification

Focused tests must prove:

1. A fresh snapshot causes zero Printify calls.
2. A stale snapshot is returned while only one refresh is queued.
3. Web and worker contention results in one external refresh through the Redis lock.
4. A 429 causes one bounded failover and never a third attempt.
5. All accounts cooling down returns stale data without an external request.
6. Global metadata is shared across stores.
7. Cost, SKU, and availability never leak between shops.
8. Wizard mockup preparation no longer directly calls `getBlueprintVariants()`.
9. Catalog budgeting stays below 80 requests per minute per account.
10. Migration preserves current variant/color/size behavior for blueprint/provider `706/99`.

Run focused Printify, wizard-generation, cache, request-gate, and migration tests, followed by the production build and `git diff --check`.

## Non-goals

- Rotating accounts for product creation, publishing, uploads, orders, or shop resources.
- Bypassing Printify limits with unlimited tokens or merchant accounts.
- Changing store-to-Printify-shop ownership.
- Deploying or refreshing production data as part of the implementation.
