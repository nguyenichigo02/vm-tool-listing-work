# Printify Variant Limit Publish Guard Design

Date: 2026-08-17
Status: Approved for planning

## Problem

Printify allows a product payload to contain the full catalog variant matrix, but one listing may have at most 100 enabled color-size combinations. The application currently builds the full matrix, logs the pre-limit enabled count, and silently changes every enabled variant after the first 100 to `is_enabled: false` immediately before the Printify request.

That truncation breaks the publish pipeline's source-of-truth contract. The draft still contains the user's full color and size selection, while the created Printify product and its Shopify copy contain only the first 100 enabled variants. The Shopify post-sync repair then reorders options from `draft.enabledSizes`, including values that may no longer exist on the synchronized product. The observed production failure selected 106 available variants; silent truncation removed every `5XL` combination, and Shopify rejected `productOptionsReorder` with `OPTION_VALUE_DOES_NOT_EXIST`.

## Goals

- Prevent publish from starting when the current available Printify selection exceeds 100 enabled variants.
- Show the exact available selection count and a direct path back to Step 3 so the user can remove colors or sizes.
- Make the publish API the authoritative guard and leave no listing, attempt, outbox, Printify product, or Shopify product behind when preflight rejects the selection.
- Replace silent truncation with an explicit typed failure before any Printify write.
- Keep Shopify option repair aligned with the actual enabled Printify matrix even when catalog availability changes.
- Make retries selection-aware so a user-edited draft does not reuse an external stage created from a different variant selection.
- Recover the existing production partial failure by updating the existing Printify product rather than creating a duplicate.

## Non-Goals

- Do not increase or bypass Printify's 100-enabled-variant limit.
- Do not automatically deselect colors or sizes.
- Do not split one wizard publish into multiple product listings.
- Do not delete or replace existing external products automatically.
- Do not change pricing, mockup generation, placement, collection, media, or sales-channel ordering except where necessary to enforce the variant contract.
- Do not add a Prisma migration.

## Official Constraint

Printify's Help Center states that one listing supports at most 100 product variants, where variants are the combined color-size choices. The Printify API documentation separately requires clients to include all variants when updating a product. Therefore, a payload may contain hundreds of variant records as long as no more than 100 are enabled.

The application must model these as two distinct counts:

- `totalVariants`: every catalog variant included in the create/update payload.
- `enabledVariantCount`: available variants selected by the user and sent with `is_enabled: true`; this count must be at most 100.

## Design Decisions

### Shared Limit Contract

Add one domain module that owns the limit, result shape, error type, user copy, and selection fingerprint:

```ts
export const PRINTIFY_MAX_ENABLED_VARIANTS = 100;

export type PrintifyVariantLimitResult = {
  selectedCount: number;
  limit: number;
  excessCount: number;
  exceeded: boolean;
  enabledVariantIds: number[];
  selectionFingerprint: string;
};

export class PrintifyVariantLimitError extends Error {
  readonly code = "PRINTIFY_VARIANT_LIMIT_EXCEEDED";
  readonly selectedCount: number;
  readonly limit: number;
  readonly excessCount: number;
}
```

The count must come from `computeEnabledVariantSelection(...)`, which already applies selected colors, global or per-color sizes, and catalog availability. It must not use `selectedColors.length * enabledSizes.length`, because size availability differs by color and provider.

`selectionFingerprint` is a stable SHA-256 digest of the sorted enabled Printify variant IDs. Sorting makes the fingerprint independent of UI ordering while retaining exact selection identity.

### Server-Side Variant Preflight

Create a server-only preflight service that:

1. Resolves the selected template and Printify account for the draft.
2. Loads the account/shop-scoped catalog through the existing `ensureVariantCostCache(...)` path.
3. Resolves selected store color names from `enabledColorIds`.
4. Calls `computeEnabledVariantSelection(...)` with `enabledSizesByColor` and `enabledSizes`.
5. Returns `PrintifyVariantLimitResult`.

The draft GET route already loads this catalog for Step 5's `?expand=sizes` response. That load should be reused for both grouped size data and variant-limit evaluation so Step 5 does not make a second Printify/catalog request.

If catalog loading fails, readiness must report a catalog-check error and disable publish rather than assume the count is safe. The authoritative POST preflight returns a retryable service error in this case and creates no publish records.

### Step 3 And Step 5 Experience

Step 3 shows an exact live counter derived from the same available catalog rows:

```text
96/100 biến thể Printify
```

At 101 or more, it changes to an error state:

```text
106/100 biến thể Printify — vượt quá 6
Hãy bỏ bớt màu hoặc kích thước trước khi publish.
```

The UI does not auto-remove selections. The user remains in control of which colors and sizes are dropped.

Step 5 adds the variant limit to the persisted readiness checklist:

```ts
type Checklist = {
  // existing fields
  variantCount: number | null;
  variantLimit: number;
  variantExcessCount: number;
  variantLimitValid: boolean;
  variantLimitCheckAvailable: boolean;
  readyToPublish: boolean;
};
```

`readyToPublish` requires both `variantLimitCheckAvailable` and `variantLimitValid`. When invalid, the Publish button is disabled and Step 5 renders a `Quay lại chọn màu/size` link to `/wizard/{draftId}/step-3`.

### Authoritative Publish API Guard

`POST /api/wizard/drafts/{id}/publish` must run variant preflight after session, draft, store, template, and content validation but before entering the transaction that creates or retries listings.

When the selection exceeds 100, return HTTP 422:

```json
{
  "code": "PRINTIFY_VARIANT_LIMIT_EXCEEDED",
  "error": "Bạn đang chọn 106 biến thể. Printify chỉ cho phép tối đa 100 biến thể. Hãy bỏ bớt 6 biến thể trước khi publish.",
  "selectedCount": 106,
  "limit": 100,
  "excessCount": 6
}
```

The rejected request must not create or update `Listing`, `PublishAttempt`, `PublishJob`, or `PublishOutbox`, and must not enqueue a worker job. This applies to new publishes and manual retries.

### Worker Defense And Removal Of Silent Truncation

Remove the loop that silently changes overflow variants to disabled. Before Printify create or update, count the final payload variants with `is_enabled === true`. If the count exceeds 100, throw `PrintifyVariantLimitError` before marking the first external write and before calling the Printify client.

The worker remains a defense against stale catalog state or jobs enqueued by older application versions. It maps this error to stable `PublishErrorCode` value `PRINTIFY_VARIANT_LIMIT_EXCEEDED`, marks the attempt/listing failed using the existing finalizer, and exposes actionable Step 5 copy. It must not retry automatically because user selection is required.

Move payload debug logging after validation, or log both `requestedEnabledVariants` and `outgoingEnabledVariants`, so logs cannot claim that Printify received a count the application changed later.

### Shopify Option Source Of Truth

Shopify post-sync repair must only reorder values that exist in the synchronized product. Preserve the user's configured size order, but intersect it with sizes present in `printifyRows`:

```ts
const actualSizes = uniqueInOrder(printifyRows.map((row) => row.size));
const actualSizeKeys = new Set(actualSizes.map(normalize));
const configuredSizeKeys = new Set(configuredSizes.map(normalize));
const configuredActualSizes = configuredSizes.filter((size) => actualSizeKeys.has(normalize(size)));
const unorderedActualSizes = actualSizes.filter((size) => !configuredSizeKeys.has(normalize(size)));
const orderedSizes = orderSizeValues([...configuredActualSizes, ...unorderedActualSizes]);
```

The implementation may use normalized sets rather than the illustrative pseudocode above. The invariant is that every value sent to Shopify exists in the actual enabled matrix. The same rule applies to colors, which are already derived from `printifyRows`.

### Selection-Aware Retry

Persist the preflight `selectionFingerprint` and enabled variant count in the Printify publish job's `progressData`. No schema change is needed.

When retrying an existing `FAILED` or `PARTIAL_FAILURE` listing:

- If the current fingerprint equals the successful Printify stage fingerprint, the existing carry-forward behavior remains allowed.
- If the fingerprint differs or the successful legacy stage has no fingerprint, do not carry the Printify stage forward.
- Reuse `listing.printifyProductId` and update that product with the new selection; never create a replacement merely because the fingerprint changed.
- Shopify repair runs only after the updated Printify product has synchronized and uses the actual returned matrix.

The conservative legacy rule avoids claiming that an old external product represents a newly edited draft.

### Existing Production Draft

For wizard `cmsx24uyn009c5azsis5shsw3`, the user must reduce the available selection from 106 to at most 100 before retrying. After deployment:

1. The API computes a new fingerprint.
2. The existing successful Printify stage lacks a matching fingerprint or has a different one, so it is not carried forward.
3. The worker updates Printify product `6a82dab9fc2f04505500a3a0` rather than creating another product.
4. Printify sync updates the existing Shopify-linked product.
5. Shopify option repair uses the actual post-update matrix, so it cannot submit a removed `5XL` value.

No production data repair or external mutation is part of the implementation deployment itself. Recovery occurs only when an authorized user edits the draft and explicitly retries publish.

## Error Handling

Use these stable outcomes:

| Condition | HTTP/job code | Behavior |
|---|---|---|
| Selection is 0 | existing no-variants validation | Block publish |
| Selection is 1–100 | none | Allow publish |
| Selection is over 100 in POST preflight | `PRINTIFY_VARIANT_LIMIT_EXCEEDED`, HTTP 422 | No DB or external write |
| Catalog unavailable during POST preflight | service error, HTTP 503 | No DB or external write; user may retry |
| Worker observes over 100 | `PRINTIFY_VARIANT_LIMIT_EXCEEDED`, terminal | No external write; require user edit |
| Shopify actual matrix lacks configured size | none | Filter absent value before reorder |

Raw Printify or Shopify error strings remain in technical metadata and logs; the UI uses stable Vietnamese copy.

## Tests

### Domain Tests

- 99 and 100 available selected variants pass.
- 101 and 106 available selected variants fail with exact counts.
- Unavailable variants do not count.
- Global-size and per-color-size selection produce exact enabled IDs.
- Fingerprints are stable across input ordering and change when any enabled ID changes.

### API Tests

- POST returns 422 with the stable response contract at 101 variants.
- Rejection occurs before the transaction and produces no listing, attempt, jobs, or outbox.
- Catalog lookup failure returns 503 without side effects.
- A 100-variant selection reaches the existing transaction path.

### UI And Checklist Tests

- Checklist readiness is false when the count exceeds 100 or cannot be checked.
- Step 5 displays `selected/100`, the excess count, and the Step 3 link.
- Publish is disabled for an invalid variant selection.
- Step 3 counter updates for global and per-color size changes.

### Worker And Shopify Regression Tests

- Product create/update throws before the client call for 101 enabled variants.
- The silent cap no longer exists.
- Worker maps the typed error to a terminal actionable failure without retry.
- A configured `5XL` absent from actual rows is not passed to `productOptionsReorder`.
- The production-shaped 106-row case is rejected before publish.
- A changed retry fingerprint reruns Printify using the existing product ID.
- An unchanged fingerprint may carry a successful Printify stage forward.

## Rollout And Verification

1. Deploy application and worker code together so the API guard and worker defense agree.
2. Verify focused domain, API, checklist, Step 3/Step 5, worker, and Shopify post-sync tests.
3. Run the production build, Prisma validation, and `git diff --check`.
4. Load the affected draft and confirm Step 5 shows `106/100`, disables Publish, and links to Step 3.
5. Do not edit the production draft during deployment verification.
6. After an authorized user reduces the selection, retry once and verify that the existing Printify and Shopify product IDs are reused and the listing reaches `ACTIVE`.

## Success Criteria

- No publish request with more than 100 available enabled Printify variants creates a listing or external product.
- No code silently changes the user's selected variant matrix.
- Step 5 explains the exact count and required user action.
- Shopify option reorder never receives a color or size absent from the actual enabled matrix.
- A changed retry selection updates the existing Printify product instead of carrying stale state forward or creating a duplicate.
