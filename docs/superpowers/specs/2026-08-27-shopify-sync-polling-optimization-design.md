# Shopify Sync Polling Optimization Design

Date: 2026-08-27
Status: Approved and implemented locally; pending commit, push, and deployment
Scope: `PRINTIFY_SHOPIFY_CHANNEL` synchronization only

## Summary

Replace the current broad Shopify variant scan on every five-second poll with an
external-ID-first flow and a sparse, exact-SKU fallback. The worker must continue to
verify the complete Shopify SKU set before marking a listing active, but it must not
repeatedly scan up to 1,000 unrelated Shopify variants while waiting for Printify's
native Shopify synchronization.

The approved target is a reduction of at least 95% in Shopify GraphQL requests during
a normal ten-minute sync wait, without creating replacement products, weakening SKU
verification, or changing retry and post-sync unpublish semantics.

## Production Evidence

The ThreadsMuse incident on 2026-08-27 established the following baseline:

- Three overlapping publishes waited for Printify-to-Shopify synchronization.
- Their wait loops completed 72, 72, and 64 broad Shopify scans respectively.
- Every broad scan fetched up to ten pages of 100 `productVariants`, producing about
  2,080 Shopify GraphQL page requests across the three listings.
- A live measurement of the exact page query reported a cost of 29 points. The store's
  observed bucket was 2,000 points with a restore rate of 100 points per second.
- No Shopify `THROTTLED`, HTTP 429, or `Shopify sync poll failed` event was present in
  the incident window. The existing polling did not cause the observed sync timeout,
  but it ran close to the app/store throttle budget under concurrency.
- Printify's native synchronization completed after the app's ten-minute timeout. A
  later manual retry reused the existing Printify product and reconciled the late
  Shopify product by Printify external ID.

This evidence distinguishes the two concerns:

1. The provider sync delay caused the timeout.
2. The broad fallback scan creates unnecessary Shopify load while waiting.

## Existing Behavior

`waitForPrintifyShopifySync()` currently performs this sequence on every loop:

1. Read the existing persisted Shopify product ID when available.
2. GET the Printify product and inspect its `external` IDs.
3. If no exact match is confirmed, call
   `fetchRecentShopifyVariantCandidates()` with:
   - `maxPages: 10`
   - `useUpdatedAfterFilter: false`
   - an empty Shopify search query
4. Fetch up to 1,000 Shopify variants and group them by product.
5. Repeat after a five-second sleep until the ten-minute deadline.

The exact-SKU matcher is correct and must remain authoritative. The expensive part is
candidate discovery, not candidate verification.

## Goals

- Reduce Shopify GraphQL page requests by at least 95% during a ten-minute wait.
- Prefer the authoritative Shopify product ID returned in Printify `external` metadata.
- Preserve recovery when Printify external metadata is absent or delayed.
- Preserve exact enabled-SKU-set verification before persisting a Shopify product ID.
- Preserve retry reuse of an already successful Printify stage.
- Avoid synchronized Shopify bursts when multiple listings wait for the same store.
- Respect Shopify GraphQL cost metadata and back off before exhausting the app/store
  bucket.
- Keep current terminal `SHOPIFY_SYNC_TIMEOUT` behavior in this phase.

## Non-Goals

- No Shopify or Printify account/link changes.
- No Prisma migration or persisted schema change.
- No Shopify product creation fallback.
- No Printify product republish during a Shopify-stage retry.
- No change to Direct Shopify publishing.
- No change to collection, media, sales-channel publication, or post-sync Printify
  unpublish behavior.
- No webhook-driven reconciliation in this phase.
- No extension of the ten-minute foreground timeout or automatic late-sync background
  repair in this phase. Those may be designed separately after polling load is reduced.
- No cleanup of existing duplicate, skeleton, or orphan Shopify products.

## Approved Strategy

Use a hybrid strategy with two discovery paths:

1. **Primary path: Printify external ID**
2. **Safety path: sparse targeted Shopify SKU search**

The worker must never execute an unfiltered 1,000-variant Shopify scan as part of this
sync wait.

## Detailed Flow

### 1. Establish the synchronization window

Derive a stable `syncWindowStartedAt` for candidate filtering:

1. Use the earliest `firstExternalWriteStartedAt` in the current attempt lineage.
2. Otherwise use the resumed attempt's start time.
3. Otherwise use the listing creation time.
4. Only as a final fallback use the current worker start time.

This timestamp must survive manual retry. A Shopify product created after attempt 1 but
before attempt 2 must not be excluded merely because the retry started later.

No new database field is required. The value can be derived from existing listing,
attempt, and resume lineage data loaded by the worker.

### 2. Poll Printify as the primary source

Keep the existing Printify product GET polling interval initially at five seconds. This
does not consume the Shopify app/store GraphQL bucket.

For each Printify response:

- Extract all non-empty external Shopify product IDs.
- If no external ID exists, do not immediately query broad Shopify candidates.
- If an external ID exists, normalize it to a Shopify GID and fetch that product by ID.
- Validate that product with the existing exact-SKU-set matcher.
- If the product is complete, return the match immediately.
- If the product exists but is still a one-variant skeleton or has missing/partial SKUs,
  keep waiting. Do not persist it as the final listing product.

To prevent repeatedly validating the same incomplete external product every five
seconds, cache its last validation result within the in-memory wait call and revalidate
that unchanged ID no more often than once every 15 seconds. A changed external ID is
validated immediately.

### 3. Run a sparse targeted Shopify fallback

The fallback exists for recovery when Printify external metadata is missing, stale, or
never populated.

Schedule:

- Do not run the fallback during the first 60 seconds.
- Starting at 60 seconds, run it at most once every 60 seconds.
- Apply deterministic jitter of up to 10 seconds based on `listingId` so concurrent
  listings for one store do not query Shopify simultaneously.
- Over a ten-minute wait, one listing must perform no more than ten targeted discovery
  queries.

Candidate query:

- Choose a deterministic non-empty sentinel SKU from the enabled Printify SKU set.
- Query Shopify `products` using an escaped exact SKU filter and a quoted
  `updated_at:>='syncWindowStartedAt'` date filter.
- Sort by `UPDATED_AT` descending and request at most three products in one page.
- Never use an empty query.
- Never paginate this discovery query.
- Deduplicate returned product IDs defensively.
- Prefer a title equal to the listing title within the three newest candidates, but
  title is a ranking signal rather than proof.
- Fetch the full variants for at most those three newest candidate products by ID.
- Use the full existing exact-SKU-set matcher on each fetched product.

The sentinel SKU only discovers a small candidate set. It must never replace full SKU
verification.

### 4. Preserve exact matching invariants

A candidate is valid only when all existing invariants pass:

- Every enabled Printify variant has a non-empty SKU.
- Printify SKUs are unique.
- Every Shopify variant used for matching has a non-empty SKU.
- Shopify SKUs are unique.
- The complete Shopify SKU set equals the complete enabled Printify SKU set.
- Partial overlap, title equality, handle similarity, creation time, or one sentinel SKU
  alone cannot produce a match.

On success, persist the Shopify product ID and all variant mappings through the existing
idempotent persistence path.

### 5. Handle Shopify throttle metadata

Add a scoped Shopify GraphQL response mode that exposes successful response metadata
without changing existing `graphql()` callers. The new result must include:

- `requestedQueryCost`
- `actualQueryCost`
- `maximumAvailable`
- `currentlyAvailable`
- `restoreRate`

The targeted fallback uses this metadata as follows:

- If Shopify returns a throttle error, do not fail the publish attempt immediately.
- Calculate a minimum retry delay from the missing capacity and `restoreRate`.
- Apply a floor of 15 seconds and a ceiling of 120 seconds.
- Skip targeted fallback attempts until that delay expires.
- Continue the lightweight Printify external-ID polling during the Shopify backoff.
- Log safe cost and delay numbers, never credentials or raw response bodies.

Because the optimized fallback is already sparse, throttle handling is defense in depth,
not the primary request-reduction mechanism.

## Request Budget

The implementation must satisfy these budgets for one listing over a ten-minute wait:

| Path | Current behavior | Required behavior |
| --- | ---: | ---: |
| Broad candidate pages | Up to ~720 | 0 |
| Targeted discovery pages | 0 | At most 10 |
| Candidate product verification | Unbounded within broad scans | At most 3 per fallback run; normally 0 |
| External-ID verification | Every loop when present | Immediate on change, otherwise at most once per 15 seconds |

For the common case where Printify external ID appears with a complete Shopify product,
the expected Shopify work is one product-by-ID query, plus additional pagination only if
the product has more than 100 variants.

The acceptance target is at least a 95% reduction against the measured 720 Shopify page
requests per timed-out listing. The expected reduction is 97-99%.

## Concurrency

- Each listing keeps its own wait state.
- Deterministic fallback jitter prevents a thundering herd for one store.
- This phase does not introduce a global store-level mutex because targeted searches are
  capped and infrequent.
- A future shared store observer or webhook consumer is explicitly deferred unless live
  metrics show the hybrid design is still insufficient.

## Retry And Reconciliation

Existing retry contracts remain in force:

- If the Printify stage previously succeeded and `listing.printifyProductId` exists, the
  retry must skip create, update, upload, and `publish.json`.
- The retry may GET the existing Printify product, inspect external IDs, query Shopify,
  persist mappings, and run existing post-sync actions.
- `syncWindowStartedAt` must come from the original external-write lineage so targeted
  search can find a product created before the manual retry.
- A valid persisted Shopify product ID is checked before running targeted discovery.
- `SHOPIFY_SYNC_TIMEOUT` remains the terminal code when no exact match exists by the
  current ten-minute deadline.
- No replacement Shopify product is created after timeout.

## Error Handling

- **Printify GET transient failure:** log safe identifiers, apply existing Printify request
  gate behavior, and continue within the overall deadline.
- **Shopify throttle:** apply cost-aware backoff and continue Printify polling.
- **Shopify 5xx/network error:** skip that targeted fallback cycle and try again at the
  next eligible interval.
- **Invalid or partial external product:** retain waiting state; do not persist the ID.
- **Multiple exact candidates:** treat as ambiguous and do not choose silently. Log safe
  product IDs and finish with the existing timeout behavior unless a persisted/external
  ID disambiguates the product.
- **Missing or duplicate expected SKU:** fail through the existing validation path; do not
  perform a Shopify candidate search.

## Observability

Extend the existing safe poll snapshot with:

- `shopifyDiscoveryMode`: `none`, `existing_id`, `external_id`, or `targeted_sku`
- `shopifyRequestCount`
- `targetedSearchCount`
- `externalValidationCount`
- `lastTargetedSearchAt`
- `nextTargetedSearchAt`
- `requestedQueryCost` and `currentlyAvailable` when supplied by Shopify
- `throttleBackoffMs` when applied

Logging requirements:

- Log one compact line when a targeted search runs.
- Log when an external ID changes or becomes complete.
- Do not log every skipped fallback opportunity.
- Preserve listing, Printify product, Shopify product, and attempt identifiers.
- Never log tokens, credentials, complete API payloads, or raw response bodies.

These values may remain in `PublishJob.progressData`; no schema migration is required.

## Files Expected To Change During Implementation

- `src/lib/publish/shopify-sync.ts`
  - scheduling, targeted candidate discovery, exact validation, jitter, and request budget
- `src/lib/publish/shopify-sync.test.ts`
  - behavior and request-count tests
- `src/lib/publish/worker.ts`
  - stable synchronization-window input and safe progress metadata
- `src/lib/publish/worker.test.ts`
  - retry lineage and worker integration assertions
- `src/lib/shopify/client.ts`
  - scoped GraphQL cost/throttle metadata support
- `src/lib/shopify/client.test.ts`
  - metadata parsing and throttle error behavior

No Prisma schema or migration file is expected.

## Test Specification

### Candidate discovery tests

- No broad Shopify candidate query runs during the first 60 seconds.
- The fallback query contains an escaped exact SKU and original sync-window filter.
- The fallback query is never empty.
- The fallback requests at most three newest products and one page.
- The fallback runs no more than once per 60 seconds, excluding deterministic jitter.
- Multiple listings receive stable, different jitter values where their IDs differ.
- A sentinel match still requires a complete exact SKU-set match.
- Partial, extra, missing, empty, and duplicate SKU sets are rejected.
- More than one exact candidate is treated as ambiguous.

### External-ID tests

- A complete external product returns without a targeted fallback search.
- An incomplete external product is not persisted.
- An unchanged incomplete external ID is not revalidated more than once per 15 seconds.
- A changed external ID is validated immediately.
- Products with more than 100 variants paginate only the selected product, not the store
  catalog.

### Retry tests

- A resumed successful Printify stage performs no create, update, upload, or publish call.
- A product created between attempt 1 and attempt 2 remains eligible through the original
  sync window.
- Retry can match by persisted Shopify ID, Printify external ID, or targeted exact SKU.
- Existing post-sync mapping and optional Printify unpublish behavior remains unchanged.

### Throttle tests

- Successful GraphQL metadata is parsed without changing existing `graphql()` return
  behavior.
- Shopify throttle response calculates a bounded delay from available capacity and restore
  rate.
- Targeted search pauses during throttle backoff while Printify polling continues.
- A throttle event does not prematurely convert the listing to `PARTIAL_FAILURE`.

### Request-budget tests

- A simulated ten-minute wait with no external ID performs zero broad scans and at most
  ten targeted discovery queries.
- Three concurrent simulated listings remain within their individual budgets and do not
  issue targeted queries at the same instant when jitter differs.

## Verification Boundary

Implementation verification must include:

- focused `shopify-sync` tests
- focused Shopify client tests
- focused publish worker tests
- production build
- Prisma validation only if Prisma-facing files unexpectedly change
- `git diff --check`

A production smoke test, when separately authorized, should verify:

1. One normal listing that receives an external ID quickly.
2. Two or more concurrent listings for the same store.
3. No unfiltered `productVariants` query in logs or captured request metadata.
4. Exact 66-SKU mapping for the observed T-shirt blueprint/provider fixture.
5. Shopify request counters stay within the spec budget.
6. Retry still reuses an existing Printify product after a simulated or real timeout.

No live publish, retry, restart, deploy, account change, or production data mutation is
authorized by this specification.

## Rollout And Rollback

- Deploy the polling change independently from unrelated publish modifications.
- Start with ThreadsMuse because its recent incident provides a measured baseline.
- Compare request counters and terminal outcomes before and after deployment.
- Roll back the code change if exact-SKU matches regress, ambiguous candidates are selected,
  or Shopify request counts exceed the stated budget.
- Do not roll back by changing Shopify/Printify account links or by deleting provider
  products.

## Deferred Follow-Up

After this bounded optimization is verified, a separate design may address late syncs that
complete after ten minutes. Candidate approaches are:

- a low-frequency background reconciler up to a longer overall deadline
- Shopify `products/create`/`products/update` webhooks with idempotent SKU matching
- a shared per-store sync observer for concurrent waiting listings

These are intentionally excluded from the current implementation scope.

## Approved Decisions

- Use external-ID-first discovery.
- Keep a sparse exact-SKU fallback for resilience.
- First fallback after 60 seconds; subsequent fallback no more than once per 60 seconds.
- Cap discovery at three newest products and one page.
- Validate at most three candidate products per fallback run.
- Preserve complete exact-SKU-set matching as the only success proof.
- Add deterministic jitter and cost-aware throttle backoff.
- Keep the current ten-minute terminal timeout in this phase.
- Write specification only; do not implement, commit, push, deploy, restart, or retry.
