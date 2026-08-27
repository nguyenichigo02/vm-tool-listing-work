# Shopify Sync Polling Optimization Implementation Plan

> **Status:** Implemented and verified locally on 2026-08-27. The unchecked task boxes below preserve the original test-first execution sequence; they are not an instruction to rerun the work.

**Goal:** Replace repeated 1,000-variant Shopify scans with external-ID-first polling and a bounded exact-SKU fallback that reduces Shopify GraphQL load by at least 95% without weakening publish verification.

**Architecture:** Keep Printify as the primary asynchronous signal. When Printify exposes a Shopify external ID, fetch and validate only that Shopify product. When the external ID is absent, run a sparse one-page search for one exact expected SKU, then fetch and validate only the small candidate set. Add cost metadata and bounded backoff at the Shopify client boundary, while preserving the existing exact enabled-SKU-set matcher and retry lifecycle.

**Tech Stack:** TypeScript, Node `fetch`, Shopify Admin GraphQL API, Prisma adapter, Node `node:test`, `tsx`, Next.js worker runtime, BullMQ/PM2 production worker.

**Spec:** `docs/superpowers/specs/2026-08-27-shopify-sync-polling-optimization-design.md`

## Global Constraints

- The worker must never execute an unfiltered 1,000-variant Shopify scan as part of this sync wait.
- Preserve complete exact-SKU-set matching as the only success proof.
- A resumed successful Printify stage must not call create, update, upload, or `publish.json`.
- Keep the current ten-minute terminal timeout in this phase.
- No Prisma schema or migration file is expected.
- No Shopify or Printify account/link changes, product cleanup, replacement product creation, deploy, restart, or live retry is part of implementation.
- Do not change Direct Shopify publishing, collection/media behavior, sales-channel publication, or post-sync Printify unpublish semantics.
- Do not log tokens, credentials, raw request payloads, complete response bodies, or client objects.
- Preserve unrelated dirty worktree changes; stage only files belonging to this plan.
- Use static top-level imports and the repository's existing TypeScript import conventions.

---

## File Map

The implementation is limited to existing boundaries:

- Modify `src/lib/shopify/client.ts`: expose calculated-cost metadata for the sync path and classify GraphQL throttle errors while keeping existing `graphql()` callers compatible.
- Add `src/lib/shopify/client.test.ts`: test successful cost metadata and HTTP 200 GraphQL throttle errors with mocked `fetch`.
- Modify `src/lib/publish/shopify-sync.ts`: add deterministic polling policy, targeted SKU discovery, external-ID validation cadence, throttle-aware fallback scheduling, and compact poll snapshots.
- Modify `src/lib/publish/shopify-sync.test.ts`: test scheduling, query construction, candidate discovery, external-ID precedence, exact matching, throttle backoff, and request budgets.
- Modify `src/lib/publish/worker.ts`: derive the stable synchronization-window timestamp from attempt lineage and pass it into the sync helper; persist the new safe progress fields.
- Modify `src/lib/publish/worker.test.ts`: assert lineage timestamp propagation and that the Printify Shopify-channel worker keeps the no-republish retry contract.

No new runtime service, database table, Prisma field, webhook subscription, or migration is planned.

## Shared Interfaces

Use these names and shapes consistently across tasks:

~~~ts
export type ShopifySyncDiscoveryMode =
  | "none"
  | "existing_id"
  | "external_id"
  | "targeted_sku";

export type ShopifyGraphqlThrottleStatus = {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
};

export type ShopifyGraphqlCost = {
  requestedQueryCost: number;
  actualQueryCost: number | null;
  throttleStatus: ShopifyGraphqlThrottleStatus;
};

export type ShopifyGraphqlResult<T> = {
  data: T;
  cost: ShopifyGraphqlCost | null;
};
~~~

The existing `ShopifySyncMatch` and `EnabledPrintifyVariantMatrixRow` types remain the source of truth for matching and mapping.

---

### Task 1: Add Shopify GraphQL Cost and Throttle Metadata

**Files:**
- Modify: `src/lib/shopify/client.ts`
- Add test: `src/lib/shopify/client.test.ts`

**Interfaces:**
- Consumes: existing `ShopifyClient.graphql<T>()`, `ShopifyApiError`, and `ShopifyAuthError`.
- Produces: `ShopifyClient.graphqlWithMetadata<T>(query, variables)` returning `Promise<ShopifyGraphqlResult<T>>`; existing `graphql<T>()` continues returning `Promise<T>`.

- [ ] **Step 1: Write the failing successful-metadata test**

Mock `globalThis.fetch` with a response containing `extensions.cost`. Assert that the new method returns the data and all throttle fields:

~~~ts
test("graphqlWithMetadata returns Shopify cost and throttle status", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        data: { shop: { name: "ThreadsMuse" } },
        extensions: {
          cost: {
            requestedQueryCost: 29,
            actualQueryCost: 29,
            throttleStatus: {
              maximumAvailable: 2000,
              currentlyAvailable: 1971,
              restoreRate: 100,
            },
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  try {
    const client = new ShopifyClient("example.myshopify.com", "secret-token");
    const result = await client.graphqlWithMetadata<{ shop: { name: string } }>(
      "query Test { shop { name } }",
    );

    assert.equal(result.data.shop.name, "ThreadsMuse");
    assert.deepEqual(result.cost, {
      requestedQueryCost: 29,
      actualQueryCost: 29,
      throttleStatus: {
        maximumAvailable: 2000,
        currentlyAvailable: 1971,
        restoreRate: 100,
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
~~~

- [ ] **Step 2: Run the focused test and verify it fails**

Run:

~~~bash
pnpm exec tsx --test src/lib/shopify/client.test.ts
~~~

Expected: FAIL because `ShopifyClient.graphqlWithMetadata` does not exist.

- [ ] **Step 3: Write the failing HTTP 200 throttle test**

Shopify can return HTTP 200 with a GraphQL error body. Add a test requiring a structured code and cost:

~~~ts
test("graphqlWithMetadata classifies a GraphQL THROTTLED body", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        errors: [
          {
            message: "Throttled",
            extensions: { code: "THROTTLED" },
          },
        ],
        extensions: {
          cost: {
            requestedQueryCost: 29,
            actualQueryCost: null,
            throttleStatus: {
              maximumAvailable: 2000,
              currentlyAvailable: 4,
              restoreRate: 100,
            },
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  try {
    const client = new ShopifyClient("example.myshopify.com", "secret-token");
    await assert.rejects(
      client.graphqlWithMetadata("query Test { shop { name } }"),
      (error: unknown) =>
        error instanceof ShopifyApiError &&
        error.code === "THROTTLED" &&
        error.cost?.throttleStatus.currentlyAvailable === 4,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
~~~

- [ ] **Step 4: Run the throttle test and verify it fails**

Run:

~~~bash
pnpm exec tsx --test src/lib/shopify/client.test.ts
~~~

Expected: FAIL because the current error has no structured GraphQL code/cost fields.

- [ ] **Step 5: Implement the metadata request path**

Refactor the existing response handling into `graphqlWithMetadata<T>()`:

1. Keep the current URL, HTTP method, headers, and request body.
2. Preserve 401/403 as `ShopifyAuthError`.
3. Preserve non-2xx responses as `ShopifyApiError`.
4. Parse `extensions.cost` only when its numeric fields are valid; otherwise use `cost: null`.
5. Parse GraphQL error extensions and set `ShopifyApiError.code` to the first string error code.
6. Set `ShopifyApiError.cost` when cost metadata is present.
7. Keep `graphql<T>()` as a wrapper returning only `.data`.
8. Do not alter mutation methods or the default API version.

Use a structured error shape equivalent to:

~~~ts
export class ShopifyApiError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly cost?: ShopifyGraphqlCost | null,
  ) {
    super(message);
    this.name = "ShopifyApiError";
  }
}
~~~

- [ ] **Step 6: Run the client tests and verify they pass**

Run:

~~~bash
pnpm exec tsx --test src/lib/shopify/client.test.ts
~~~

Expected: PASS, including all pre-existing client tests.

- [ ] **Step 7: Commit the isolated client change**

Check that only client metadata/error handling and its tests are included, then run:

~~~bash
git add src/lib/shopify/client.ts src/lib/shopify/client.test.ts
git commit -m "feat: expose Shopify GraphQL throttle metadata"
~~~

---

### Task 2: Add Pure Targeted-Search Scheduling and Query Helpers

**Files:**
- Modify: `src/lib/publish/shopify-sync.ts`
- Test: `src/lib/publish/shopify-sync.test.ts`

**Interfaces:**
- Consumes: `EnabledPrintifyVariantMatrixRow[]` and Task 1 cost types.
- Produces:
  - `selectSentinelSku(printifyRows): string | null`
  - `buildTargetedVariantSearchQuery(sku, syncWindowStartedAt): string`
  - `computeTargetedSearchJitterMs(listingId)`: number
  - `isTargetedSearchDue(nowMs, startedAtMs, lastSearchAtMs, jitterMs)`: boolean
  - `computeThrottleBackoffMs(cost): number`

- [ ] **Step 1: Write failing sentinel and query tests**

Add tests proving deterministic selection and non-empty escaped search construction:

~~~ts
test("selectSentinelSku returns the first stable non-empty SKU", () => {
  const rows = [
    { sku: "", printifyVariantId: 1 },
    { sku: "APP-XS-WHITE", printifyVariantId: 2 },
    { sku: "APP-S-WHITE", printifyVariantId: 3 },
  ] as EnabledPrintifyVariantMatrixRow[];

  assert.equal(selectSentinelSku(rows), "APP-XS-WHITE");
});

test("buildTargetedVariantSearchQuery includes exact SKU and sync window", () => {
  assert.equal(
    buildTargetedVariantSearchQuery("APP-XS-WHITE", "2026-08-27T08:15:40.185Z"),
    'sku:"APP-XS-WHITE" AND updated_at:>=\'2026-08-27T08:15:40.185Z\'',
  );
});

test("buildTargetedVariantSearchQuery escapes quotes and backslashes", () => {
  assert.equal(
    buildTargetedVariantSearchQuery('APP"XS\\WHITE', "2026-08-27T08:15:40.185Z"),
    'sku:"APP\\"XS\\\\WHITE" AND updated_at:>=\'2026-08-27T08:15:40.185Z\'',
  );
});
~~~

- [ ] **Step 2: Run the helper tests and verify they fail**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/shopify-sync.test.ts
~~~

Expected: FAIL because the helper exports do not exist.

- [ ] **Step 3: Write failing cadence and throttle-backoff tests**

Use fake timestamps to assert the first targeted search starts after 60 seconds, repeats at most once per 60 seconds, and jitter remains stable:

~~~ts
test("targeted search waits one minute and then runs once per minute", () => {
  const jitterMs = computeTargetedSearchJitterMs("listing-a");

  assert.ok(jitterMs >= 0 && jitterMs <= 10_000);
  assert.equal(computeTargetedSearchJitterMs("listing-a"), jitterMs);
  assert.equal(isTargetedSearchDue(59_999 + jitterMs, 0, null, jitterMs), false);
  assert.equal(isTargetedSearchDue(60_000 + jitterMs, 0, null, jitterMs), true);
  assert.equal(
    isTargetedSearchDue(119_999 + jitterMs, 0, 60_000 + jitterMs, jitterMs),
    false,
  );
  assert.equal(
    isTargetedSearchDue(120_000 + jitterMs, 0, 60_000 + jitterMs, jitterMs),
    true,
  );
});

test("computeThrottleBackoffMs is bounded", () => {
  assert.equal(
    computeThrottleBackoffMs({
      requestedQueryCost: 200,
      actualQueryCost: null,
      throttleStatus: {
        maximumAvailable: 2000,
        currentlyAvailable: 4,
        restoreRate: 100,
      },
    }),
    15_000,
  );

  assert.equal(
    computeThrottleBackoffMs({
      requestedQueryCost: 200,
      actualQueryCost: null,
      throttleStatus: {
        maximumAvailable: 2000,
        currentlyAvailable: 0,
        restoreRate: 1,
      },
    }),
    120_000,
  );
});
~~~

- [ ] **Step 4: Run the scheduling tests and verify they fail**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/shopify-sync.test.ts
~~~

Expected: FAIL because scheduling helpers do not exist.

- [ ] **Step 5: Implement the pure helpers**

Implement these exact rules:

1. `selectSentinelSku` trims rows in stable order and returns the first non-empty SKU, or `null`.
2. `buildTargetedVariantSearchQuery` escapes backslashes and double quotes and emits `sku:"..." AND updated_at:>=...`.
3. `computeTargetedSearchJitterMs` hashes the listing ID into an integer in `[0, 10_000]`.
4. `isTargetedSearchDue` returns false before `60_000 + jitterMs` and before 60 seconds after the previous targeted search.
5. `computeThrottleBackoffMs` calculates `max(0, requestedQueryCost - currentlyAvailable) / restoreRate * 1_000`, clamped to `[15_000, 120_000]`; it returns 0 when capacity is sufficient or metadata is absent.

- [ ] **Step 6: Run the helper tests and verify they pass**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/shopify-sync.test.ts
~~~

Expected: PASS for new helper cases and all existing matcher tests.

- [ ] **Step 7: Commit the pure scheduling change**

~~~bash
git add src/lib/publish/shopify-sync.ts src/lib/publish/shopify-sync.test.ts
git commit -m "feat: add bounded Shopify sync polling policy"
~~~

---

### Task 3: Implement One-Page Targeted Candidate Discovery

**Files:**
- Modify: `src/lib/publish/shopify-sync.ts`
- Test: `src/lib/publish/shopify-sync.test.ts`

**Interfaces:**
- Consumes: `ShopifyClient.graphqlWithMetadata`, query helpers from Task 2, and the optional listing title.
- Produces: `fetchTargetedShopifyProductCandidates(input): Promise<{ products: ShopifyTargetedProductCandidate[]; cost: ShopifyGraphqlCost | null }>` containing at most the three newest product candidates; full product variant verification remains at the sync boundary.

- [ ] **Step 1: Write the failing one-page request test**

Use a mocked metadata client and assert one call with `first: 3`, a non-empty exact SKU/time query, `sortKey: UPDATED_AT`, `reverse: true`, and no pagination:

~~~ts
test("targeted discovery requests the three newest products in one page", async () => {
  const calls: Array<Record<string, unknown> | undefined> = [];
  const queries: string[] = [];
  const client = {
    graphqlWithMetadata: async <T>(
      query: string,
      variables?: Record<string, unknown>,
    ) => {
      queries.push(query);
      calls.push(variables);
      return {
        data: {
          products: {
            nodes: [
              {
                id: "gid://shopify/Product/1",
                title: "Example T-shirt",
                handle: "example-t-shirt",
                createdAt: "2026-08-27T08:44:51Z",
                updatedAt: "2026-08-27T08:44:56Z",
              },
            ],
          },
        },
        cost: null,
      } as { data: T; cost: null };
    },
  };

  const result = await fetchTargetedShopifyProductCandidates({
    client,
    sentinelSku: "APP-XS-WHITE",
    syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
  });

  assert.equal(result.products.length, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    first: 3,
    query: 'sku:"APP-XS-WHITE" AND updated_at:>=\'2026-08-27T08:15:40.185Z\'',
  });
  assert.match(queries[0], /sortKey: UPDATED_AT/);
  assert.match(queries[0], /reverse: true/);
});
~~~

- [ ] **Step 2: Run the targeted discovery test and verify it fails**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/shopify-sync.test.ts
~~~

Expected: FAIL because `fetchTargetedShopifyProductCandidates` does not exist.

- [ ] **Step 3: Write candidate-cap and throttle-propagation tests**

Add cases that:

- defensively deduplicate product IDs before returning discovery candidates;
- request and return at most the three newest product IDs;
- return the metadata cost from a successful discovery request;
- rethrow a `ShopifyApiError` with code `THROTTLED` instead of treating it as an empty result.

- [ ] **Step 4: Implement targeted discovery**

Use a dedicated `ProductsForPrintifySync` query that sends:

~~~ts
{
  first: 3,
  query: buildTargetedVariantSearchQuery(
    input.sentinelSku,
    input.syncWindowStartedAt,
  ),
}
~~~

Rules:

1. Make exactly one `products` request with `sortKey: UPDATED_AT` and `reverse: true`.
2. Return at most three candidate product nodes and response cost metadata.
3. Never send `query: ""`.
4. If the sentinel is empty, return an empty result without calling Shopify.
5. On `ShopifyApiError.code === "THROTTLED"`, rethrow the structured error.
6. Defensively deduplicate the returned product IDs.
7. Preserve the API's newest-three boundary, then rank exact listing-title equality first within that bounded set.

- [ ] **Step 5: Preserve the full-verification boundary**

Do not treat discovery nodes as proof of a match. Return only the bounded product discovery
nodes from this helper; Task 4 fetches each selected product by ID, paginates only that
product when necessary, and applies the complete exact-SKU matcher. Treat title, handle,
timestamp, and sentinel SKU as discovery signals only.

- [ ] **Step 6: Run targeted discovery tests and verify they pass**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/shopify-sync.test.ts
~~~

Expected: PASS for one-page query construction, candidate cap, and throttle propagation; Task 4 owns the full-product verification assertions.

- [ ] **Step 7: Commit targeted discovery**

~~~bash
git add src/lib/publish/shopify-sync.ts src/lib/publish/shopify-sync.test.ts
git commit -m "feat: use targeted SKU discovery for Shopify sync"
~~~

---

### Task 4: Refactor the Sync Wait Loop to External-ID-First

**Files:**
- Modify: `src/lib/publish/shopify-sync.ts`
- Test: `src/lib/publish/shopify-sync.test.ts`

**Interfaces:**
- Consumes: existing Printify `getProduct()`, exact SKU matcher, targeted discovery from Task 3, and the existing poll callback.
- Produces: `waitForPrintifyShopifySync(input)` with its existing successful return type and these additional inputs:
  - `listingId: string`
  - `syncWindowStartedAt: string`
  - `shopifyClient: Pick<ShopifyClient, "graphql" | "graphqlWithMetadata">`
  - optional `targetedSearchIntervalMs?: number` for tests
  - optional `externalValidationIntervalMs?: number` for tests

- [ ] **Step 1: Write the failing request-budget test**

Create a fake-clock ten-minute wait with no Printify external ID. Record all Shopify calls and assert zero broad scans, at most ten targeted calls, a maximum page size of ten, and a non-empty query:

~~~ts
test("ten-minute wait performs bounded targeted discovery without broad scans", async () => {
  let nowMs = 0;
  let targetedCalls = 0;
  const graphqlVariables: Array<Record<string, unknown> | undefined> = [];

  const promise = waitForPrintifyShopifySync({
    listingId: "listing-budget",
    printifyRows: [
      {
        printifyVariantId: 1,
        sku: "APP-XS-WHITE",
        colorName: "White",
        size: "XS",
      },
    ] as EnabledPrintifyVariantMatrixRow[],
    printifyShopId: 19831287,
    printifyProductId: "printify-1",
    printifyClient: {
      getProduct: async () => ({ external: null, variants: [] }),
    },
    shopifyClient: {
      graphqlWithMetadata: async <T>(
        _query: string,
        variables?: Record<string, unknown>,
      ) => {
        targetedCalls += 1;
        graphqlVariables.push(variables);
        return {
          data: {
            products: {
              nodes: [],
            },
          },
          cost: null,
        } as { data: T; cost: null };
      },
      graphql: async <T>() => ({ product: null }) as T,
    },
    timeoutMs: 600_000,
    intervalMs: 5_000,
    syncWindowStartedAt: "2026-08-27T08:15:40.185Z",
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
  });

  await assert.rejects(promise, ShopifySyncTimeoutError);
  assert.ok(targetedCalls <= 10);
  assert.ok(graphqlVariables.every((value) => value?.first === 3));
  assert.ok(
    graphqlVariables.every(
      (value) =>
        typeof value?.query === "string" &&
        value.query.length > 0,
    ),
  );
});
~~~

- [ ] **Step 2: Run the budget test and verify it fails**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/shopify-sync.test.ts
~~~

Expected: FAIL because the current loop calls the broad `productVariants` query every five seconds with `first=100` and an empty query.

- [ ] **Step 3: Write external-ID precedence tests**

Add cases for:

1. Complete external product: one full product-by-ID verification and zero targeted searches.
2. Missing external ID: targeted search only at the sparse schedule.
3. Incomplete external product: no success and revalidation no more often than 15 seconds.
4. Changed external ID: immediate validation of the new ID.
5. Existing persisted Shopify product ID: exact validation before discovery.
6. Complete exact match from targeted candidates: return `ShopifySyncMatch`.
7. Partial, extra, missing, empty, or duplicate SKU sets: continue waiting.

- [ ] **Step 4: Implement external-ID-first ordering**

Refactor the loop in this order:

1. If `existingShopifyProductId` exists and validation is due, fetch it by ID and run exact matching.
2. GET the Printify product and extract external IDs.
3. For each new external ID, fetch that Shopify product by ID immediately and run exact matching.
4. For an unchanged incomplete external ID, skip its product-by-ID request until the 15-second cadence.
5. If no exact match exists and targeted discovery is due, select a sentinel SKU and run one targeted query.
6. For each selected product ID, fetch the complete product by ID and apply the exact matcher. Collect the non-null per-product matches; return only when exactly one candidate matches. If multiple candidates match exactly, log the safe product IDs as ambiguous and continue waiting rather than letting a combined selector choose one arbitrarily.
7. Sleep for the existing Printify interval and continue.

The loop must not call `fetchRecentShopifyVariantCandidates`. Remove that call from this
Printify Shopify-channel flow, but retain the legacy `waitForShopifyProductSync()` and its
helper unless a separate, explicitly approved Direct-flow change removes their consumers.

For this optimized function, replace the old `updatedAfterIso` input with the required
`syncWindowStartedAt`; keep `updatedAfterIso` only on the legacy
`waitForShopifyProductSync()` contract. Harden the exact matcher while touching this path:
reject empty or duplicate expected Printify SKUs, empty or duplicate Shopify SKUs, and
never let a `Map.set` overwrite a duplicate Shopify SKU.

- [ ] **Step 5: Extend poll snapshots**

Extend `ShopifySyncPollSnapshot` with:

~~~ts
shopifyDiscoveryMode: ShopifySyncDiscoveryMode;
shopifyRequestCount: number;
targetedSearchCount: number;
externalValidationCount: number;
lastTargetedSearchAt: string | null;
nextTargetedSearchAt: string | null;
requestedQueryCost: number | null;
currentlyAvailable: number | null;
throttleBackoffMs: number;
~~~

Keep `elapsedMs`, `externalCount`, `candidateCount`, `bestOverlap`, and `bestCandidate`. `candidateCount` now describes targeted candidate nodes rather than a fabricated 1,000-row scan.

- [ ] **Step 6: Implement throttle-aware fallback handling**

When targeted discovery throws a `ShopifyApiError` with code `THROTTLED`:

1. Read the error cost metadata.
2. Compute a delay with `computeThrottleBackoffMs`.
3. Set the next targeted-search time and backoff counter in memory.
4. Continue lightweight Printify GET polling.
5. Do not mark the listing `PARTIAL_FAILURE` because of throttle alone.
6. Do not retry targeted discovery before the delay expires.

For non-throttle Shopify 5xx/network errors, log the safe error and skip the current targeted opportunity.

If a product-by-ID read is throttled, retain the existing incomplete state and cadence;
do not convert the listing to `PARTIAL_FAILURE`, and do not trigger an immediate retry
outside the same bounded schedule.

- [ ] **Step 7: Run sync tests and verify they pass**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/shopify-sync.test.ts
~~~

Expected: PASS for request budget, external precedence, exact matching, incomplete products, throttle backoff, and existing sync tests.

- [ ] **Step 8: Commit the wait-loop refactor**

~~~bash
git add src/lib/publish/shopify-sync.ts src/lib/publish/shopify-sync.test.ts
git commit -m "perf: make Shopify sync polling external-id first"
~~~

---

### Task 5: Pass the Stable Attempt-Lineage Sync Window From the Worker

**Files:**
- Modify: `src/lib/publish/worker.ts`
- Test: `src/lib/publish/worker.test.ts`

**Interfaces:**
- Consumes: existing listing/attempt data, `waitForPrintifyShopifySync()`, and persisted attempt timestamps. Load the current attempt and its `resumeFromAttemptId` ancestors with `id`, `resumeFromAttemptId`, `firstExternalWriteStartedAt`, `startedAt`, and `createdAt`.
- Produces: `resolveShopifySyncWindowStartedAt(input): string` and a worker call passing `listingId` and `syncWindowStartedAt`.

- [ ] **Step 1: Write failing lineage precedence tests**

Cover this precedence:

1. Earliest non-null `firstExternalWriteStartedAt` in the attempt lineage.
2. Earliest attempt `startedAt`.
3. `listing.createdAt`.
4. Current worker start time.

Use the incident dates to prove a manual retry does not exclude a product created during attempt 1:

~~~ts
test("sync window uses original external-write timestamp across retry", () => {
  const value = resolveShopifySyncWindowStartedAt({
    listingCreatedAt: "2026-08-27T08:14:19.183Z",
    currentWorkerStartedAt: "2026-08-27T08:52:40.326Z",
    attemptLineage: [
      {
        firstExternalWriteStartedAt: "2026-08-27T08:15:40.185Z",
        startedAt: "2026-08-27T08:15:40.059Z",
      },
      {
        firstExternalWriteStartedAt: null,
        startedAt: "2026-08-27T08:52:40.326Z",
      },
    ],
  });

  assert.equal(value, "2026-08-27T08:15:40.185Z");
});
~~~

- [ ] **Step 2: Run worker tests and verify the new test fails**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/worker.test.ts
~~~

Expected: FAIL because the lineage resolver and new sync input are not implemented.

- [ ] **Step 3: Implement stable sync-window derivation**

Use existing attempt lineage data; do not add a database field. Start at
`options.publishAttemptId`, follow `resumeFromAttemptId` until null with a visited-ID guard,
and pass the resulting lineage to `resolveShopifySyncWindowStartedAt`. Choose the earliest
non-null `firstExternalWriteStartedAt`; if none exists choose the earliest non-null lineage
`startedAt`; then `listing.createdAt`; finally the current worker start time. Retain the
current worker timestamp for execution metrics rather than using it as the candidate filter.
The worker must load the attempt relation explicitly because the current listing query only
loads variants, jobs, and the draft-design pair.

- [ ] **Step 4: Persist new safe progress data**

When `onPoll` updates `PublishJob.progressData`, merge the new snapshot without discarding existing recovery data. Store only numeric counters, ISO timestamps, modes, safe IDs, and safe error codes/messages.

- [ ] **Step 5: Assert the retry no-republish contract**

Preserve tests proving a resumed successful Printify stage performs no external write:

~~~ts
assert.equal(printifyClient.createProduct.mock.calls.length, 0);
assert.equal(printifyClient.updateProduct.mock.calls.length, 0);
assert.equal(printifyClient.publishProduct.mock.calls.length, 0);
~~~

The retry may still GET the existing Printify product, issue Shopify read queries, persist mappings, and run existing post-sync `unpublishProduct()` when enabled.

- [ ] **Step 6: Run worker tests and verify they pass**

Run:

~~~bash
pnpm exec tsx --test src/lib/publish/worker.test.ts
~~~

Expected: PASS for lineage, progress merge, retry reuse, and existing worker tests.

- [ ] **Step 7: Commit worker integration**

~~~bash
git add src/lib/publish/worker.ts src/lib/publish/worker.test.ts
git commit -m "fix: preserve Shopify sync window across retries"
~~~

---

### Task 6: Complete Contract and Regression Coverage

**Files:**
- Modify: `src/lib/shopify/client.test.ts` (created in Task 1)
- Modify: `src/lib/publish/shopify-sync.test.ts`
- Modify: `src/lib/publish/worker.test.ts`

**Interfaces:**
- Consumes: all interfaces from Tasks 1–5.
- Produces: automated regression coverage for request budgets, exact matching, throttling, and retry invariants.

- [ ] **Step 1: Add request-budget assertions**

Verify:

- ten-minute no-external-ID wait performs zero broad scans;
- no more than ten targeted discovery pages per listing;
- each targeted page requests at most three newest products;
- at most three candidate products are verified per targeted run;
- external-ID success avoids targeted discovery;
- three concurrent simulated listings have independent counters and stable jitter.

- [ ] **Step 2: Add exact-matcher safety assertions**

Reject empty expected SKU sets, missing Shopify SKU, duplicate Printify SKU, duplicate Shopify SKU, partial overlap, extra Shopify SKU, title-only match, sentinel-only match, and ambiguous multiple exact candidates. For targeted discovery, verify each selected product independently and assert that two exact products produce no automatic winner.

- [ ] **Step 3: Add client error assertions**

Verify:

- existing `graphql()` callers still receive only data;
- `graphqlWithMetadata()` receives cost fields;
- HTTP 200 `THROTTLED` becomes a structured error;
- HTTP 401/403 remains `ShopifyAuthError` ;
- HTTP 5xx remains `ShopifyApiError` ;
- credentials are absent from errors and progress data.

- [ ] **Step 4: Add timeout and retry assertions**

Verify:

- `SHOPIFY_SYNC_TIMEOUT` remains the terminal code at the current ten-minute deadline;
- throttle does not directly mark `PARTIAL_FAILURE`;
- resumed Printify stage does not call `publish.json` ;
- exact match persists all variant mappings;
- post-sync unpublish remains after exact match and only when enabled.

- [ ] **Step 5: Run the combined focused suites**

Run:

~~~bash
pnpm exec tsx --test src/lib/shopify/client.test.ts src/lib/publish/shopify-sync.test.ts src/lib/publish/worker.test.ts
~~~

Expected: PASS with no broad-query request-budget regression.

- [ ] **Step 6: Commit the regression coverage**

~~~bash
git add src/lib/shopify/client.test.ts src/lib/publish/shopify-sync.test.ts src/lib/publish/worker.test.ts
git commit -m "test: cover bounded Shopify sync request budgets"
~~~

---

### Task 7: Build and Static Verification

**Files:**
- Inspect: files changed in Tasks 1–6
- Modify: none unless focused verification exposes an implementation defect

**Interfaces:**
- Consumes: completed implementation and tests from Tasks 1–6.
- Produces: verified local artifacts; no production mutation.

- [ ] **Step 1: Check final changed-file scope**

Run:

~~~bash
git status --short
git diff --stat HEAD~6..HEAD
~~~

Expected: only Shopify client, publish sync, worker, focused tests, and explicitly approved documentation appear in implementation commits. Preserve unrelated pre-existing changes such as `infra/zammad/`.

- [ ] **Step 2: Run the focused suites from a fresh invocation**

Run:

~~~bash
pnpm exec tsx --test src/lib/shopify/client.test.ts src/lib/publish/shopify-sync.test.ts src/lib/publish/worker.test.ts
~~~

Expected: PASS.

- [ ] **Step 3: Run the production build**

Run:

~~~bash
pnpm run build
~~~

Expected: PASS, or an unrelated baseline failure is reported with its exact command output and not attributed to this change.

- [ ] **Step 4: Validate Prisma only if Prisma-facing files changed**

If no Prisma file changed, record that no schema validation was needed. If a Prisma-facing file changed unexpectedly, run:

~~~bash
pnpm exec prisma validate
~~~

Expected: PASS.

- [ ] **Step 5: Run whitespace validation**

Run:

~~~bash
git diff --check HEAD~6..HEAD
~~~

Expected: no output and exit code 0.

- [ ] **Step 6: Review request-budget evidence**

Record focused test results showing:

- broad candidate scans: `0`;
- maximum targeted discovery pages per listing: `10`;
- maximum targeted page size: `10`;
- maximum candidate product verification per fallback: `3`;
- external-ID path avoids targeted discovery.

Do not claim production behavior until a separately authorized smoke test is run. This plan does not authorize deploy, restart, publish, retry, or account access.

---

## Execution Handoff

The plan is ready for implementation after the user chooses an execution mode. The first implementation task is Task 1 so the sync code can consume structured Shopify throttle metadata without changing existing callers. The late-sync background reconciler and webhook design remain out of scope.
