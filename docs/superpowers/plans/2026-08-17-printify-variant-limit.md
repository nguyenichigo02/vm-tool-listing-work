# Printify Variant Limit Publish Guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Block publish before any DB or external write when the current available Printify selection exceeds 100 enabled variants, keep Shopify option repair aligned with the actual enabled matrix, and make retries selection-aware.

**Architecture:** A shared variant-limit contract evaluates exact enabled Printify variant IDs produced by the existing catalog selection helper. A server preflight loads the account/shop-scoped catalog and is consumed by draft readiness, the publish POST route, and retry selection fingerprinting; the worker independently asserts the same limit before external writes. Step 3 and Step 5 surface actionable counts, while Shopify repair intersects configured ordering with values that actually exist after Printify sync.

**Tech Stack:** TypeScript, Next.js App Router, React 19, Zustand, Prisma/PostgreSQL, BullMQ/Redis, Printify API, Shopify Admin GraphQL API, Node test runner through `tsx --test`.

## Global Constraints

- Printify supports at most 100 enabled color-size variants per listing; full payloads may still contain disabled catalog variants.
- Never silently deselect or disable user-selected overflow variants.
- Reject an over-limit publish before creating or mutating `Listing`, `PublishAttempt`, `PublishJob`, or `PublishOutbox`.
- Reject before any Printify or Shopify write.
- Do not split a wizard publish into multiple external products.
- Do not delete or replace an existing external product automatically.
- Reuse an existing `listing.printifyProductId` when a changed selection must be republished.
- Do not add a Prisma migration; persist selection metadata in existing `PublishJob.progressData`.
- Use top-level static imports only; no function-body `import()`.
- Preserve unrelated dirty mailbox changes.
- Do not stage or commit during this documentation/implementation session unless the user explicitly authorizes it later.

---

## File Responsibility Map

- `src/lib/printify/variant-limit.ts`: shared limit constant, result type, evaluator, typed error, and Vietnamese message builder; safe for client and server imports.
- `src/lib/publish/variant-preflight.ts`: server-only catalog loading, exact selection resolution, and SHA-256 selection fingerprinting.
- `src/lib/printify/product.ts`: final payload assertion before Printify create/update; no silent cap.
- `src/lib/publish/errors.ts`: stable terminal error code and user copy.
- `src/app/api/wizard/drafts/[id]/checklist.ts`: incorporate evaluated variant readiness into `readyToPublish`.
- `src/app/api/wizard/drafts/[id]/route.ts`: load catalog once for grouped sizes plus readiness.
- `src/app/api/wizard/drafts/[id]/publish/route.ts`: authoritative HTTP 422/503 preflight and fingerprint-aware stage carry-forward.
- `src/components/wizard/step3/SizePicker.tsx`: local selected-combination counter and over-limit presentation.
- `src/app/(authed)/wizard/[draftId]/step-5/page.tsx`: blocking checklist item, exact count, and Step 3 link.
- `src/lib/wizard/use-wizard-store.ts`: checklist transport fields.
- `src/lib/publish/shopify-post-sync.ts`: option ordering restricted to actual Printify rows.
- `src/lib/publish/worker.ts`: worker defense, selection metadata preservation, and existing-product retry.

---

### Task 1: Shared Variant Limit Contract

**Files:**
- Create: `src/lib/printify/variant-limit.ts`
- Create: `src/lib/printify/variant-limit.test.ts`

**Interfaces:**
- Consumes: final enabled Printify variant IDs from `computeEnabledVariantSelection(...)` or final payload variants.
- Produces: `PRINTIFY_MAX_ENABLED_VARIANTS`, `PrintifyVariantLimitResult`, `evaluatePrintifyVariantLimit(...)`, `assertPrintifyVariantLimit(...)`, and `PrintifyVariantLimitError`.

- [ ] **Step 1: Write failing domain tests**

Create table-driven tests covering 99, 100, 101, and 106 unique IDs, plus duplicate IDs. The evaluator must count unique IDs, preserve a sorted copy for deterministic downstream fingerprinting, and return exact excess count.

```ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PRINTIFY_MAX_ENABLED_VARIANTS,
  PrintifyVariantLimitError,
  assertPrintifyVariantLimit,
  evaluatePrintifyVariantLimit,
} from "./variant-limit";

describe("Printify variant limit", () => {
  for (const selectedCount of [99, 100, 101, 106]) {
    it(`evaluates ${selectedCount} unique enabled variants`, () => {
      const ids = Array.from({ length: selectedCount }, (_, index) => selectedCount - index);
      const result = evaluatePrintifyVariantLimit([...ids, ids[0]]);
      assert.equal(result.selectedCount, selectedCount);
      assert.equal(result.limit, PRINTIFY_MAX_ENABLED_VARIANTS);
      assert.equal(result.exceeded, selectedCount > 100);
      assert.equal(result.excessCount, Math.max(0, selectedCount - 100));
      assert.deepEqual(result.enabledVariantIds, [...ids].sort((a, b) => a - b));
    });
  }

  it("throws a typed actionable error above the limit", () => {
    assert.throws(
      () => assertPrintifyVariantLimit(Array.from({ length: 101 }, (_, index) => index + 1)),
      (error) =>
        error instanceof PrintifyVariantLimitError &&
        error.code === "PRINTIFY_VARIANT_LIMIT_EXCEEDED" &&
        error.selectedCount === 101 &&
        error.excessCount === 1,
    );
  });
});
```

- [ ] **Step 2: Run the test and verify RED**

Run:

```bash
./node_modules/.bin/tsx --test src/lib/printify/variant-limit.test.ts
```

Expected: FAIL because `variant-limit.ts` does not exist.

- [ ] **Step 3: Implement the shared contract**

Use a client-safe module with no Node-only imports:

```ts
export const PRINTIFY_MAX_ENABLED_VARIANTS = 100;

export type PrintifyVariantLimitResult = {
  selectedCount: number;
  limit: number;
  excessCount: number;
  exceeded: boolean;
  enabledVariantIds: number[];
};

export class PrintifyVariantLimitError extends Error {
  readonly code = "PRINTIFY_VARIANT_LIMIT_EXCEEDED" as const;
  readonly selectedCount: number;
  readonly limit: number;
  readonly excessCount: number;

  constructor(result: PrintifyVariantLimitResult) {
    super(
      `Bạn đang chọn ${result.selectedCount} biến thể. Printify chỉ cho phép tối đa ${result.limit} biến thể. Hãy bỏ bớt ${result.excessCount} biến thể trước khi publish.`,
    );
    this.name = "PrintifyVariantLimitError";
    this.selectedCount = result.selectedCount;
    this.limit = result.limit;
    this.excessCount = result.excessCount;
  }
}

export function evaluatePrintifyVariantLimit(enabledVariantIds: number[]): PrintifyVariantLimitResult {
  const uniqueIds = [...new Set(enabledVariantIds)].sort((a, b) => a - b);
  const selectedCount = uniqueIds.length;
  const excessCount = Math.max(0, selectedCount - PRINTIFY_MAX_ENABLED_VARIANTS);
  return {
    selectedCount,
    limit: PRINTIFY_MAX_ENABLED_VARIANTS,
    excessCount,
    exceeded: excessCount > 0,
    enabledVariantIds: uniqueIds,
  };
}

export function assertPrintifyVariantLimit(enabledVariantIds: number[]): PrintifyVariantLimitResult {
  const result = evaluatePrintifyVariantLimit(enabledVariantIds);
  if (result.exceeded) throw new PrintifyVariantLimitError(result);
  return result;
}
```

- [ ] **Step 4: Run the domain test and verify GREEN**

Run the Step 2 command. Expected: PASS.

---

### Task 2: Exact Server Preflight And Selection Fingerprint

**Files:**
- Create: `src/lib/publish/variant-preflight.ts`
- Create: `src/lib/publish/variant-preflight.test.ts`
- Modify: `src/lib/printify/variant-catalog.test.ts`

**Interfaces:**
- Consumes: draft store/template IDs, `enabledColorIds`, `enabledSizes`, `enabledSizesByColor`, store colors, and account/shop-scoped `CachedVariant[]`.
- Produces: `evaluateDraftVariantPreflight(...)` and `loadDraftVariantPreflight(...)`, returning `PrintifyVariantLimitResult & { selectionFingerprint: string; variants: CachedVariant[] }`.

- [ ] **Step 1: Add failing tests for exact selection and fingerprinting**

Build catalog fixtures where availability differs by color. Test global selection, per-color selection, unavailable rows, stable ordering, and the 106-row production shape.

```ts
it("counts only selected available per-color combinations", () => {
  const result = evaluateDraftVariantPreflight({
    variants: [
      cached(1, "Black", "S", true),
      cached(2, "Black", "5XL", true),
      cached(3, "Pink", "S", true),
      cached(4, "Pink", "5XL", false),
    ],
    selectedColorNames: ["Black", "Pink"],
    enabledSizes: ["S", "5XL"],
    enabledSizesByColor: {
      Black: ["S", "5XL"],
      Pink: ["S", "5XL"],
    },
  });

  assert.equal(result.selectedCount, 3);
  assert.equal(result.exceeded, false);
  assert.deepEqual(result.enabledVariantIds, [1, 2, 3]);
});

it("creates the same SHA-256 fingerprint for the same IDs in a different order", () => {
  const first = selectionFingerprint([3, 1, 2]);
  const second = selectionFingerprint([2, 3, 1]);
  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
});
```

- [ ] **Step 2: Run focused tests and verify RED**

```bash
./node_modules/.bin/tsx --test src/lib/publish/variant-preflight.test.ts src/lib/printify/variant-catalog.test.ts
```

Expected: FAIL because the preflight functions do not exist.

- [ ] **Step 3: Implement pure evaluation and server loading**

Use top-level static imports, including `createHash` from `node:crypto`, `getClientForStore`, `ensureVariantCostCache`, and `computeEnabledVariantSelection`.

```ts
import { createHash } from "node:crypto";

import { getClientForStore } from "@/lib/printify/account";
import {
  type CachedVariant,
  computeEnabledVariantSelection,
  ensureVariantCostCache,
} from "@/lib/printify/variant-catalog";
import { evaluatePrintifyVariantLimit } from "@/lib/printify/variant-limit";

export function selectionFingerprint(enabledVariantIds: number[]): string {
  const stableIds = [...new Set(enabledVariantIds)].sort((a, b) => a - b);
  return createHash("sha256").update(stableIds.join(",")).digest("hex");
}
```

`evaluateDraftVariantPreflight(...)` must call `computeEnabledVariantSelection(...)`, then `evaluatePrintifyVariantLimit(...)`, then attach the fingerprint. `loadDraftVariantPreflight(...)` must resolve the active/default template and use the same account/shop arguments already used by draft `?expand=sizes`.

- [ ] **Step 4: Run focused tests and verify GREEN**

Run the Step 2 command. Expected: PASS.

---

### Task 3: Draft Readiness And Single Catalog Load

**Files:**
- Modify: `src/app/api/wizard/drafts/[id]/checklist.ts`
- Modify: `src/app/api/wizard/drafts/[id]/route.ts`
- Modify: `src/app/api/wizard/drafts/[id]/route.test.ts`
- Modify: `src/app/api/wizard/drafts/[id]/checklist-source.test.ts`
- Modify: `src/lib/wizard/use-wizard-store.ts`

**Interfaces:**
- Consumes: `PrintifyVariantLimitResult` from Task 1 and server preflight from Task 2.
- Produces: checklist fields `variantCount`, `variantLimit`, `variantExcessCount`, `variantLimitValid`, and `variantLimitCheckAvailable`.

- [ ] **Step 1: Write failing checklist tests**

Extend `buildChecklist` to accept a second input object rather than performing another catalog lookup:

```ts
const blocked = await buildChecklist(readyDraft, {
  variantLimit: {
    selectedCount: 106,
    limit: 100,
    excessCount: 6,
    exceeded: true,
    enabledVariantIds: Array.from({ length: 106 }, (_, index) => index + 1),
  },
});

assert.equal(blocked.variantCount, 106);
assert.equal(blocked.variantLimitValid, false);
assert.equal(blocked.variantLimitCheckAvailable, true);
assert.equal(blocked.readyToPublish, false);
```

Also test a 100-row valid result and `{ variantLimit: null }`, which must set `variantLimitCheckAvailable: false` and `readyToPublish: false`.

- [ ] **Step 2: Run checklist tests and verify RED**

```bash
./node_modules/.bin/tsx --test 'src/app/api/wizard/drafts/[id]/route.test.ts' 'src/app/api/wizard/drafts/[id]/checklist-source.test.ts'
```

Expected: FAIL because `buildChecklist` does not accept or expose variant readiness.

- [ ] **Step 3: Implement checklist fields**

Add a typed optional second parameter:

```ts
export async function buildChecklist(
  draft: any,
  input: { variantLimit: PrintifyVariantLimitResult | null } = { variantLimit: null },
) {
  const variantLimitCheckAvailable = input.variantLimit !== null;
  const variantLimitValid = input.variantLimit ? !input.variantLimit.exceeded : false;
  // existing checks
  const readyToPublish =
    mockupsMatchColors &&
    contentComplete &&
    placementValid &&
    mockupsNotStale &&
    colorGroupsBalanced &&
    variantLimitCheckAvailable &&
    variantLimitValid;
}
```

Return all five new fields.

- [ ] **Step 4: Rework draft GET to load catalog once**

Replace the independent `Promise.all([buildChecklist(draft), sizes expansion])` catalog ownership with:

1. Load the preflight once through `loadDraftVariantPreflight(draft)`.
2. Pass `preflight.variantLimit` into `buildChecklist`.
3. When `expand=sizes`, call `groupSizes(preflight.variants)` instead of loading the cache again.
4. On lookup failure, log safe IDs, pass `variantLimit: null`, and return no bundled sizes.

Do not include tokens, client objects, or raw catalog payloads in logs.

- [ ] **Step 5: Extend Zustand transport types**

Update `ChecklistData` exactly:

```ts
export interface ChecklistData {
  mockupsMatchColors: boolean;
  contentComplete: boolean;
  placementValid: boolean;
  mockupsNotStale: boolean;
  colorGroupsBalanced?: boolean;
  variantCount: number | null;
  variantLimit: number;
  variantExcessCount: number;
  variantLimitValid: boolean;
  variantLimitCheckAvailable: boolean;
  readyToPublish: boolean;
}
```

- [ ] **Step 6: Run checklist tests and verify GREEN**

Run the Step 2 command plus:

```bash
./node_modules/.bin/tsx --test src/lib/wizard/use-wizard-store.test.ts
```

Expected: PASS.

---

### Task 4: Authoritative Publish POST Guard

**Files:**
- Modify: `src/app/api/wizard/drafts/[id]/publish/route.ts`
- Modify: `src/app/api/wizard/drafts/[id]/publish-route-source.test.ts`
- Create: `src/app/api/wizard/drafts/[id]/publish/variant-limit-response.test.ts`

**Interfaces:**
- Consumes: `loadDraftVariantPreflight(...)` and `PrintifyVariantLimitError`.
- Produces: HTTP 422 `PRINTIFY_VARIANT_LIMIT_EXCEEDED`, HTTP 503 `PRINTIFY_VARIANT_CHECK_UNAVAILABLE`, and a validated preflight passed into the transaction.

- [ ] **Step 1: Extract and test response builders**

Export pure response-data helpers from the route or a sibling module so exact contracts can be tested without mocking Prisma:

```ts
assert.deepEqual(variantLimitExceededBody({
  selectedCount: 106,
  limit: 100,
  excessCount: 6,
}), {
  code: "PRINTIFY_VARIANT_LIMIT_EXCEEDED",
  error: "Bạn đang chọn 106 biến thể. Printify chỉ cho phép tối đa 100 biến thể. Hãy bỏ bớt 6 biến thể trước khi publish.",
  selectedCount: 106,
  limit: 100,
  excessCount: 6,
});
```

- [ ] **Step 2: Add a source-order regression test**

Assert that `await loadDraftVariantPreflight(...)` and both early responses occur before `await prisma.$transaction(...)`. Also assert the preflight result is passed into `createPublishAttemptForListing(...)` for later fingerprint handling.

- [ ] **Step 3: Run route tests and verify RED**

```bash
./node_modules/.bin/tsx --test 'src/app/api/wizard/drafts/[id]/publish-route-source.test.ts' 'src/app/api/wizard/drafts/[id]/publish/variant-limit-response.test.ts'
```

Expected: FAIL because the route does not run preflight.

- [ ] **Step 4: Implement pre-transaction guard**

Place the check after draft/store/template/content validation and before `prisma.$transaction`:

```ts
let variantPreflight: Awaited<ReturnType<typeof loadDraftVariantPreflight>>;
try {
  variantPreflight = await loadDraftVariantPreflight(draft);
} catch (error) {
  console.error("[PublishRoute] Variant preflight unavailable", {
    draftId,
    storeId: draft.storeId,
    error: error instanceof Error ? error.message : String(error),
  });
  return NextResponse.json(
    {
      code: "PRINTIFY_VARIANT_CHECK_UNAVAILABLE",
      error: "Chưa kiểm tra được số lượng biến thể Printify. Vui lòng thử lại.",
    },
    { status: 503 },
  );
}

if (variantPreflight.exceeded) {
  return NextResponse.json(variantLimitExceededBody(variantPreflight), { status: 422 });
}
```

No DB update may precede this block.

- [ ] **Step 5: Run route tests and verify GREEN**

Run the Step 3 command. Expected: PASS.

---

### Task 5: Step 3 And Step 5 Blocking UX

**Files:**
- Modify: `src/components/wizard/step3/SizePicker.tsx`
- Modify: `src/app/(authed)/wizard/[draftId]/step-3/page.tsx`
- Modify: `src/app/(authed)/wizard/[draftId]/step-5/page.tsx`
- Modify: `src/components/mockup/custom-mockup-ui-contract.test.ts`
- Create: `src/components/wizard/step3/variant-limit-ui-source.test.ts`

**Interfaces:**
- Consumes: shared `PRINTIFY_MAX_ENABLED_VARIANTS`, per-color `availableSizes`, `sizesByColorId`, and checklist fields from Task 3.
- Produces: realtime Step 3 counter and blocking Step 5 checklist/action.

- [ ] **Step 1: Write failing Step 3 source and helper tests**

Extract a client-safe count helper in `SizePicker.tsx` or `variant-limit.ts` that only counts selected sizes supported by each selected color:

```ts
export function countSelectedAvailableCombinations(
  selectedColors: ColorTab[],
  sizesByColorId: Map<string, Set<string>>,
): number {
  return selectedColors.reduce((total, color) => {
    const selected = sizesByColorId.get(color.id) ?? new Set<string>();
    if (color.availableSizes == null) return total + selected.size;
    return total + [...selected].filter((size) => color.availableSizes!.has(size)).length;
  }, 0);
}
```

Test 100 as valid and 101 as exceeded. Source tests must require the copy `biến thể Printify` and `vượt quá`.

- [ ] **Step 2: Write failing Step 5 contract tests**

Assert the page:

- reads `variantLimitValid` and `variantLimitCheckAvailable`;
- displays `${variantCount}/${variantLimit}`;
- displays `variantExcessCount`;
- contains a link to `/wizard/${draftId}/step-3` with copy `Quay lại chọn màu/size`;
- keeps `canPublish` dependent on `localChecklist.readyToPublish`.

- [ ] **Step 3: Run UI tests and verify RED**

```bash
./node_modules/.bin/tsx --test src/components/wizard/step3/variant-limit-ui-source.test.ts src/components/mockup/custom-mockup-ui-contract.test.ts
```

Expected: FAIL because the counter and checklist row do not exist.

- [ ] **Step 4: Implement Step 3 counter**

Update the SizePicker header badge:

```tsx
const selectedVariantCount = countSelectedAvailableCombinations(selectedColors, sizesByColorId);
const exceedsVariantLimit = selectedVariantCount > PRINTIFY_MAX_ENABLED_VARIANTS;

<span role={exceedsVariantLimit ? "alert" : undefined}>
  {selectedVariantCount}/{PRINTIFY_MAX_ENABLED_VARIANTS} biến thể Printify
  {exceedsVariantLimit
    ? ` — vượt quá ${selectedVariantCount - PRINTIFY_MAX_ENABLED_VARIANTS}`
    : ""}
</span>
```

Use existing flat card/border tokens. Do not add gradients, dialogs, or auto-selection behavior.

- [ ] **Step 5: Implement Step 5 blocking checklist**

Extend the local `Checklist` type and add a visible error `ChecklistItem` or adjacent callout. Use the server count as authoritative. When the check is unavailable, show `Chưa kiểm tra được số lượng biến thể Printify` and keep Publish disabled.

The 422 catch path must continue using `data.error`, so a stale browser receives the same actionable server message through the existing toast.

- [ ] **Step 6: Run UI tests and verify GREEN**

Run the Step 3 command. Expected: PASS.

---

### Task 6: Remove Silent Cap And Add Worker Defense

**Files:**
- Modify: `src/lib/printify/product.ts`
- Modify: `src/lib/printify/product.test.ts`
- Modify: `src/lib/publish/errors.ts`
- Modify: `src/lib/publish/errors.test.ts`
- Modify: `src/lib/publish/worker.ts`
- Modify: `src/lib/publish/worker.test.ts`
- Modify: `src/lib/jobs/workers/publish-worker.ts`
- Modify: `src/lib/jobs/workers/publish-worker.test.ts`

**Interfaces:**
- Consumes: `assertPrintifyVariantLimit(...)` and `PrintifyVariantLimitError`.
- Produces: no silent mutation, stable terminal code, and no external client call for overflow.

- [ ] **Step 1: Add a failing product behavior test**

Build 101 enabled payload variants, use a fake client whose `createProduct` increments a call counter, and assert typed rejection plus zero calls:

```ts
await assert.rejects(
  () => createOrUpdatePrintifyProduct(inputWithEnabledVariants(101, fakeClient)),
  (error) => error instanceof PrintifyVariantLimitError && error.selectedCount === 101,
);
assert.equal(fakeClient.createCalls, 0);
assert.equal(fakeClient.updateCalls, 0);
```

Add a source assertion that `Capping enabled variants` and the overflow mutation loop are absent.

- [ ] **Step 2: Add failing error-code tests**

Require `PublishErrorCode` and `publishUserMessageForCode(...)` to support `PRINTIFY_VARIANT_LIMIT_EXCEEDED` with user-edit copy. Require the BullMQ wrapper to convert this typed terminal error to `UnrecoverableError` after finalization, preventing automatic retry.

- [ ] **Step 3: Run focused worker tests and verify RED**

```bash
./node_modules/.bin/tsx --test src/lib/printify/product.test.ts src/lib/publish/errors.test.ts src/lib/publish/worker.test.ts src/lib/jobs/workers/publish-worker.test.ts
```

Expected: FAIL because the product helper still truncates and the code is unknown.

- [ ] **Step 4: Replace cap with assertion before logging and write marker**

In `createOrUpdatePrintifyProduct(...)`:

```ts
const enabledVariantIds = payloadVariants
  .filter((variant) => variant.is_enabled)
  .map((variant) => variant.id);
const variantLimit = assertPrintifyVariantLimit(enabledVariantIds);

console.log("[Printify] Product payload summary", {
  totalVariants: payloadVariants.length,
  requestedEnabledVariants: variantLimit.selectedCount,
  outgoingEnabledVariants: variantLimit.selectedCount,
});
```

Delete the mutating cap block entirely. Ensure the assertion runs before `client.createProduct(...)` or `client.updateProduct(...)`.

- [ ] **Step 5: Map terminal worker behavior**

Add `PRINTIFY_VARIANT_LIMIT_EXCEEDED` to `PublishErrorCode`. In the worker wrapper, detect `PrintifyVariantLimitError`, finalize with that stable code, and throw `UnrecoverableError`. The finalizer must clear `activePublishAttemptId` through existing idempotent logic.

- [ ] **Step 6: Run focused worker tests and verify GREEN**

Run the Step 3 command. Expected: PASS.

---

### Task 7: Shopify Option Ordering From Actual Rows

**Files:**
- Modify: `src/lib/publish/shopify-post-sync.ts`
- Modify: `src/lib/publish/shopify-post-sync.test.ts`
- Modify: `src/lib/publish/worker.test.ts`

**Interfaces:**
- Consumes: configured size order plus actual `printifyRows`.
- Produces: `resolveActualOrderedSizes(...)`, which never returns a value absent from actual rows.

- [ ] **Step 1: Replace source-only size-order test with behavior tests**

Export or directly test a focused helper:

```ts
assert.deepEqual(
  resolveActualOrderedSizes(
    ["XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL"],
    ["S", "M", "L", "XL", "2XL", "3XL", "4XL"],
  ),
  ["S", "M", "L", "XL", "2XL", "3XL", "4XL"],
);

assert.deepEqual(
  resolveActualOrderedSizes(["M", "S"], ["S", "M", "XS"]),
  ["M", "S", "XS"],
);
```

The second test preserves configured order for existing values and appends actual-but-unconfigured values deterministically.

- [ ] **Step 2: Run Shopify tests and verify RED**

```bash
./node_modules/.bin/tsx --test src/lib/publish/shopify-post-sync.test.ts src/lib/publish/worker.test.ts
```

Expected: FAIL because configured sizes are currently used without intersection.

- [ ] **Step 3: Implement actual-value intersection**

Use normalized keys while preserving display names:

```ts
export function resolveActualOrderedSizes(configuredSizes: string[], actualSizes: string[]): string[] {
  const uniqueActual = uniqueInOrder(actualSizes);
  const actualByKey = new Map(uniqueActual.map((size) => [normalize(size), size]));
  const configuredKeys = new Set(configuredSizes.map(normalize));
  const configuredActual = configuredSizes
    .map((size) => actualByKey.get(normalize(size)))
    .filter((size): size is string => Boolean(size));
  const remainingActual = uniqueActual.filter((size) => !configuredKeys.has(normalize(size)));
  return uniqueInOrder([...configuredActual, ...orderSizeValues(remainingActual)]);
}
```

Call it with `uniqueInOrder(input.printifyRows.map((row) => row.size))`. Remove the test that forbids deriving from Printify rows; replace it with the invariant that configured ordering is filtered through actual rows.

- [ ] **Step 4: Run Shopify tests and verify GREEN**

Run the Step 2 command. Expected: PASS.

---

### Task 8: Fingerprint-Aware Retry And Existing Product Reuse

**Files:**
- Modify: `src/app/api/wizard/drafts/[id]/publish/route.ts`
- Modify: `src/app/api/wizard/drafts/[id]/publish-route-source.test.ts`
- Modify: `src/lib/publish/worker.ts`
- Modify: `src/lib/publish/worker.test.ts`

**Interfaces:**
- Consumes: `selectionFingerprint` and selected count from Task 2.
- Produces: selection metadata in `PublishJob.progressData`, conservative carry-forward, and update of existing Printify product on changed selection.

- [ ] **Step 1: Add failing carry-forward unit tests**

Refactor `shouldCarryForwardStage(...)` to accept `selectionFingerprint`. Test:

```ts
assert.equal(
  shouldCarryForwardStage({
    listing: succeededPrintifyListing({ selectionFingerprint: "same" }),
    stage: "PRINTIFY",
    selectionFingerprint: "same",
  }),
  true,
);

assert.equal(
  shouldCarryForwardStage({
    listing: succeededPrintifyListing({ selectionFingerprint: "old" }),
    stage: "PRINTIFY",
    selectionFingerprint: "new",
  }),
  false,
);

assert.equal(
  shouldCarryForwardStage({
    listing: succeededLegacyPrintifyListingWithoutFingerprint(),
    stage: "PRINTIFY",
    selectionFingerprint: "new",
  }),
  false,
);
```

Shopify carry-forward must also be false whenever Printify cannot be carried forward for a changed selection.

- [ ] **Step 2: Add failing existing-product worker test**

Assert that a changed-selection retry with `listing.printifyProductId` calls the update path with that product ID and never calls create:

```ts
assert.match(channelSource, /productId:\s*listing\.printifyProductId/);
assert.match(channelSource, /Skipping Printify publish; resuming existing Printify product/);
```

Prefer a behavior test around `resolvePrintifyProductPublishInput(...)` if existing dependency seams permit it; source assertions alone are insufficient for product-ID choice.

- [ ] **Step 3: Run retry tests and verify RED**

```bash
./node_modules/.bin/tsx --test 'src/app/api/wizard/drafts/[id]/publish-route-source.test.ts' src/lib/publish/worker.test.ts
```

Expected: FAIL because stage carry-forward ignores selection identity.

- [ ] **Step 4: Persist selection metadata without overwriting it**

Select `progressData` on prior publish jobs. Initialize the new Printify job with:

```ts
progressData: {
  selectionFingerprint: input.variantPreflight.selectionFingerprint,
  selectedVariantCount: input.variantPreflight.selectedCount,
  enabledVariantIds: input.variantPreflight.enabledVariantIds,
  ...(printifyResumeFromAttemptId ? { resumedFromAttemptId: printifyResumeFromAttemptId } : {}),
}
```

Every later worker update to Printify `progressData` must merge these keys rather than replace them. Add a helper that reads current metadata and returns the merged Prisma JSON object; do not scatter ad hoc object spreads across retry branches.

- [ ] **Step 5: Make carry-forward fingerprint-aware**

Only carry `PRINTIFY` when the prior successful job has the identical fingerprint. Only carry `SHOPIFY` when both its existing conditions pass and Printify is also safe to carry. A missing legacy fingerprint is treated as a mismatch.

- [ ] **Step 6: Reuse external IDs on rerun**

When carry-forward is false and `listing.printifyProductId` exists, pass that ID into `resolvePrintifyProductPublishInput(...)` so `createOrUpdatePrintifyProduct(...)` uses PUT. Do not clear `listing.shopifyProductId`; the sync matcher may reuse the existing Shopify product after Printify updates it.

- [ ] **Step 7: Run retry tests and verify GREEN**

Run the Step 3 command. Expected: PASS.

---

### Task 9: Full Regression Verification And Production-Safe Handoff

**Files:**
- Verify all files listed in Tasks 1–8.
- Do not modify production data during verification.

**Interfaces:**
- Consumes: completed implementation.
- Produces: evidence that the guard, worker, retry, and UI contracts work together.

- [ ] **Step 1: Run all focused tests**

```bash
./node_modules/.bin/tsx --test \
  src/lib/printify/variant-limit.test.ts \
  src/lib/publish/variant-preflight.test.ts \
  src/lib/printify/variant-catalog.test.ts \
  src/lib/printify/product.test.ts \
  src/lib/publish/errors.test.ts \
  src/lib/publish/shopify-post-sync.test.ts \
  src/lib/publish/worker.test.ts \
  src/lib/jobs/workers/publish-worker.test.ts \
  src/lib/wizard/use-wizard-store.test.ts \
  'src/app/api/wizard/drafts/[id]/route.test.ts' \
  'src/app/api/wizard/drafts/[id]/checklist-source.test.ts' \
  'src/app/api/wizard/drafts/[id]/publish-route-source.test.ts' \
  'src/app/api/wizard/drafts/[id]/publish/variant-limit-response.test.ts' \
  src/components/wizard/step3/variant-limit-ui-source.test.ts \
  src/components/mockup/custom-mockup-ui-contract.test.ts
```

Expected: all tests PASS.

- [ ] **Step 2: Run build and schema verification**

```bash
pnpm run build
pnpm exec prisma validate
git diff --check
```

Expected: all commands exit 0.

- [ ] **Step 3: Review side-effect boundaries**

Inspect the publish route and assert in review notes:

```text
variant preflight
  -> 422/503 early return when invalid
  -> Prisma transaction only when valid
  -> outbox dispatch only after committed transaction
  -> worker limit assertion before firstExternalWriteStartedAt
  -> Printify/Shopify calls only after assertion
```

- [ ] **Step 4: Perform read-only production UI verification after deployment**

Open wizard `cmsx24uyn009c5azsis5shsw3` without editing it. Confirm:

```text
Step 5 shows 106/100
Publish is disabled
Excess count is 6
Quay lại chọn màu/size points to Step 3
No new Listing, PublishAttempt, PublishJob, or PublishOutbox is created
```

- [ ] **Step 5: Separate authorized recovery from deployment verification**

Only after the user explicitly authorizes editing/retry:

1. Reduce the available selection to at most 100.
2. Retry once.
3. Verify Printify product ID remains `6a82dab9fc2f04505500a3a0`.
4. Verify Shopify product ID remains `gid://shopify/Product/9375067504890`.
5. Verify the listing reaches `ACTIVE` and Shopify option values equal the actual Printify matrix.

Do not perform this recovery as part of implementation or deployment without separate authorization.

---

## Plan Self-Review Checklist

- Spec coverage: Tasks 1–9 cover exact counting, UI readiness, authoritative API rejection, no silent cap, worker defense, Shopify actual-value ordering, retry fingerprinting, existing-product reuse, and safe production recovery.
- Side-effect ordering: Task 4 blocks before the transaction; Task 6 blocks before the first external write.
- Type consistency: `PrintifyVariantLimitResult` excludes the server-only fingerprint; Task 2 extends it with `selectionFingerprint`, avoiding Node crypto in client bundles.
- No schema change: fingerprint and enabled IDs use existing `PublishJob.progressData`.
- No automatic data loss: no task deselects, truncates, deletes, or replaces a product.
- No commit instruction: the plan respects the user's explicit request not to create commits.
