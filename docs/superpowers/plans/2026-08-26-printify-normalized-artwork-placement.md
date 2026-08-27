# Printify Normalized Artwork Placement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish light and dark Printify artwork through a versioned 4200 x 4800 normalization pipeline and serialize the six approved placement profiles exactly, without changing Shopify mockups or placement.

**Architecture:** Add a pure Sharp-based Printify artwork normalizer and a publish-only versioned image resolver that stores a deterministic derivative while leaving the original design untouched. Both Printify publish branches consume the resolver; generic preview/mockup upload remains unchanged. Placement becomes independent of source aspect ratio and uses the approved normalized Scale, Left, and Top contract.

**Tech Stack:** TypeScript, Node.js `node:test`, Sharp 0.34, Prisma 7/PostgreSQL, existing Printify client and storage abstractions.

**Spec:** `docs/superpowers/specs/2026-08-26-printify-normalized-artwork-placement-design.md`

## Global Constraints

- This implementation changes Printify publish behavior only.
- Do not change Shopify mockup assets, composition, placement, media ordering, or sync behavior.
- Do not change `color_group_overrides`, automatic color grouping, or `buildPairedPrintifyImageGroups()` semantics.
- Do not overwrite or edit the original `Design.storagePath` file.
- Do not alter existing published Printify products automatically.
- Use top-level static imports; do not introduce function-local dynamic imports.
- Preserve all unrelated dirty-worktree changes. `prisma/schema.prisma` is already modified for unrelated work, so stage its task hunk interactively instead of staging the whole file.
- Do not deploy, run migrations on production, republish, repair, or call a Printify write API without separate authorization.

## File Map

- Create `src/lib/printify/artwork-normalizer.ts`: pure image normalization and validation.
- Create `src/lib/printify/artwork-normalizer.test.ts`: pixel/canvas contract tests.
- Create `src/lib/printify/publish-image.ts`: version-aware publish-only derivative storage and upload resolver.
- Create `src/lib/printify/publish-image.test.ts`: cache, upload, storage, and failure tests.
- Modify `src/lib/printify/placement-profile.ts`: remove source-aspect dependence from Printify placement.
- Modify `src/lib/printify/placement-profile.test.ts`: test the real 4500 x 5400 regression and all six exact profiles.
- Modify `src/lib/publish/worker.ts`: integrate normalized image resolution in both legacy and Shopify-channel publish branches.
- Modify `src/lib/publish/worker.test.ts`: enforce publish-only usage, version persistence, pair atomicity, and Shopify isolation.
- Modify `prisma/schema.prisma`: add cache-version fields to `WizardDraft` and `WizardDraftDesign`.
- Create `prisma/migrations/20260826231000_printify_normalized_asset_version/migration.sql`: additive cache-version migration.

---

### Task 1: Build the pure Printify artwork normalizer

**Files:**

- Create: `src/lib/printify/artwork-normalizer.ts`
- Create: `src/lib/printify/artwork-normalizer.test.ts`

**Interfaces:**

- Consumes: source image bytes from the existing storage provider.
- Produces:

```ts
export const PRINTIFY_ARTWORK_WIDTH_PX = 4200;
export const PRINTIFY_ARTWORK_HEIGHT_PX = 4800;
export const PRINTIFY_ARTWORK_DENSITY_DPI = 300;
export const PRINTIFY_ALPHA_THRESHOLD = 8;

export interface NormalizedPrintifyArtwork {
  buffer: Buffer;
  width: 4200;
  height: 4800;
  sourceWidth: number;
  sourceHeight: number;
  contentBounds: { left: number; top: number; width: number; height: number };
}

export class PrintifyArtworkValidationError extends Error {}

export async function normalizePrintifyArtwork(
  source: Buffer,
): Promise<NormalizedPrintifyArtwork>;
```

- Validation contract: source metadata must contain positive dimensions at least 4200 x 4800; alpha content must contain at least one pixel with alpha `>= 8`.
- Output contract: deterministic 4200 x 4800 RGBA PNG, 300 DPI metadata, visible content uniformly scaled with `fit: "inside"`, horizontally centered, and top-aligned.

- [ ] **Step 1: Write the failing canvas and alpha-bound tests**

Create in-memory Sharp fixtures instead of committing binary fixtures. The main regression fixture must be 4500 x 5400 with visible content at `{ left: 37, top: 34, width: 4426, height: 3165 }` and transparent pixels below it.

```ts
test("normalizes a padded 4500 x 5400 design to the Printify canvas", async () => {
  const source = await buildRgbaFixture({
    canvas: { width: 4500, height: 5400 },
    content: { left: 37, top: 34, width: 4426, height: 3165 },
  });

  const result = await normalizePrintifyArtwork(source);
  const metadata = await sharp(result.buffer).metadata();

  assert.equal(metadata.width, 4200);
  assert.equal(metadata.height, 4800);
  assert.equal(metadata.channels, 4);
  assert.equal(metadata.density, 300);
  assert.deepEqual(result.contentBounds, {
    left: 37,
    top: 34,
    width: 4426,
    height: 3165,
  });
  await assertVisibleContentIsTopAlignedAndCentered(result.buffer);
});

test("preserves visible aspect ratio without stretching", async () => {
  const source = await buildRgbaFixture({
    canvas: { width: 4500, height: 5400 },
    content: { left: 500, top: 300, width: 3000, height: 1500 },
  });
  const result = await normalizePrintifyArtwork(source);
  const bounds = await readVisibleBounds(result.buffer, PRINTIFY_ALPHA_THRESHOLD);
  assert.ok(Math.abs(bounds.width / bounds.height - 2) < 0.002);
});

test("ignores alpha noise below the threshold", async () => {
  const source = await buildFixtureWithAlphaNoise({ noiseAlpha: 7, contentAlpha: 255 });
  const result = await normalizePrintifyArtwork(source);
  assert.deepEqual(result.contentBounds, EXPECTED_SOLID_CONTENT_BOUNDS);
});

test("rejects empty and undersized source images", async () => {
  await assert.rejects(
    normalizePrintifyArtwork(await transparentPng(4500, 5400)),
    /no visible artwork/i,
  );
  await assert.rejects(
    normalizePrintifyArtwork(await solidPng(2100, 2400)),
    /at least 4200 x 4800/i,
  );
});
```

- [ ] **Step 2: Run the new tests and verify the module is missing**

Run:

```bash
pnpm exec tsx --test src/lib/printify/artwork-normalizer.test.ts
```

Expected: FAIL because `./artwork-normalizer` does not exist.

- [ ] **Step 3: Implement alpha-bound detection and deterministic rendering**

Use one Sharp decode for metadata/raw alpha inspection, calculate a tight thresholded bounding box, then extract and resize from the original bytes. Do not stretch and do not use file-system temporary files.

```ts
const resized = await sharp(source)
  .ensureAlpha()
  .extract({
    left: contentBounds.left,
    top: contentBounds.top,
    width: contentBounds.width,
    height: contentBounds.height,
  })
  .resize({
    width: PRINTIFY_ARTWORK_WIDTH_PX,
    height: PRINTIFY_ARTWORK_HEIGHT_PX,
    fit: "inside",
    withoutEnlargement: false,
  })
  .png()
  .toBuffer({ resolveWithObject: true });

const left = Math.floor((PRINTIFY_ARTWORK_WIDTH_PX - resized.info.width) / 2);
const right = PRINTIFY_ARTWORK_WIDTH_PX - resized.info.width - left;
const bottom = PRINTIFY_ARTWORK_HEIGHT_PX - resized.info.height;

const buffer = await sharp(resized.data)
  .extend({
    top: 0,
    bottom,
    left,
    right,
    background: { r: 0, g: 0, b: 0, alpha: 0 },
  })
  .ensureAlpha()
  .withMetadata({ density: PRINTIFY_ARTWORK_DENSITY_DPI })
  .png()
  .toBuffer();
```

Throw `PrintifyArtworkValidationError` with stable messages for unreadable input, insufficient source dimensions, and empty alpha content.

- [ ] **Step 4: Run the focused normalizer tests**

Run:

```bash
pnpm exec tsx --test src/lib/printify/artwork-normalizer.test.ts
```

Expected: PASS with output metadata and alpha-bound assertions.

- [ ] **Step 5: Commit the normalizer task**

```bash
git add src/lib/printify/artwork-normalizer.ts src/lib/printify/artwork-normalizer.test.ts
git commit -m "feat(printify): normalize publish artwork canvas"
```

---

### Task 2: Add versioned normalized-image resolution and cache schema

**Files:**

- Create: `src/lib/printify/publish-image.ts`
- Create: `src/lib/printify/publish-image.test.ts`
- Modify: `prisma/schema.prisma` in `WizardDraft` and `WizardDraftDesign`
- Create: `prisma/migrations/20260826231000_printify_normalized_asset_version/migration.sql`

**Interfaces:**

- Consumes: `normalizePrintifyArtwork()`, `ensurePrintifyImage()`, `StorageProvider`, current cached image ID/version, immutable design ID/storage path.
- Produces:

```ts
export const PRINTIFY_ASSET_VERSION = 1;

export interface ResolvedPrintifyImage {
  imageId: string;
  assetVersion: typeof PRINTIFY_ASSET_VERSION;
  normalizedStoragePath: string;
  reused: boolean;
}

export async function ensureVersionedPrintifyImage(input: {
  client: PrintifyClient;
  designId: string;
  designStoragePath: string;
  cachedImageId?: string | null;
  cachedAssetVersion?: number | null;
  storage?: StorageProvider;
  publicBaseUrl?: string | null;
}): Promise<ResolvedPrintifyImage>;
```

- The deterministic derivative path is `printify/normalized/v1/<designId>.png`.
- This resolver contains no Prisma calls. The worker persists its result only after upload succeeds.
- Generic `ensurePrintifyImage()` and `createMockupJobForDraftDesign()` remain unchanged so preview generation is not silently redefined.

- [ ] **Step 1: Write failing resolver tests**

```ts
test("reuses a current normalized Printify image without reading storage", async () => {
  const result = await ensureVersionedPrintifyImage({
    client: clientThatMustNotUpload(),
    designId: "design-1",
    designStoragePath: "originals/design-1.png",
    cachedImageId: "printify-image-1",
    cachedAssetVersion: 1,
    storage: storageThatMustNotRead(),
  });

  assert.deepEqual(result, {
    imageId: "printify-image-1",
    assetVersion: 1,
    normalizedStoragePath: "printify/normalized/v1/design-1.png",
    reused: true,
  });
});

test("rebuilds and uploads when a cached image is legacy version zero", async () => {
  const calls: string[] = [];
  const result = await ensureVersionedPrintifyImage({
    client: fakeUploadClient(calls, "normalized-image-1"),
    designId: "design-1",
    designStoragePath: "originals/design-1.png",
    cachedImageId: "legacy-image",
    cachedAssetVersion: 0,
    storage: inMemoryStorage(calls, VALID_4500_X_5400_SOURCE),
    publicBaseUrl: "https://app.example.com",
  });

  assert.equal(result.imageId, "normalized-image-1");
  assert.equal(result.assetVersion, 1);
  assert.equal(result.reused, false);
  assert.deepEqual(calls.slice(0, 3), [
    "read:originals/design-1.png",
    "write:printify/normalized/v1/design-1.png",
    "upload-url:https://app.example.com/api/files/printify/normalized/v1/design-1.png",
  ]);
});

test("does not return the legacy cache when normalization or upload fails", async () => {
  await assert.rejects(
    ensureVersionedPrintifyImage({
      client: failingUploadClient(),
      designId: "design-1",
      designStoragePath: "originals/design-1.png",
      cachedImageId: "legacy-image",
      cachedAssetVersion: 0,
      storage: inMemoryStorage([], VALID_4500_X_5400_SOURCE),
    }),
    /upload failed/i,
  );
});
```

- [ ] **Step 2: Run the resolver test and verify it fails**

Run:

```bash
pnpm exec tsx --test src/lib/printify/publish-image.test.ts
```

Expected: FAIL because `./publish-image` does not exist.

- [ ] **Step 3: Add the additive Prisma fields and migration**

Add to `WizardDraft`:

```prisma
printifyAssetVersion Int @default(0) @map("printify_asset_version")
```

Add the same field to `WizardDraftDesign`.

Create migration SQL:

```sql
ALTER TABLE "wizard_drafts"
ADD COLUMN "printify_asset_version" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "wizard_draft_designs"
ADD COLUMN "printify_asset_version" INTEGER NOT NULL DEFAULT 0;
```

Do not modify existing `printify_image_id` values. Version zero intentionally marks them as legacy.

- [ ] **Step 4: Implement the resolver using storage plus the existing uploader**

```ts
export async function ensureVersionedPrintifyImage(
  input: EnsureVersionedPrintifyImageInput,
): Promise<ResolvedPrintifyImage> {
  const normalizedStoragePath =
    `printify/normalized/v${PRINTIFY_ASSET_VERSION}/${input.designId}.png`;

  if (
    input.cachedImageId &&
    input.cachedAssetVersion === PRINTIFY_ASSET_VERSION
  ) {
    return {
      imageId: input.cachedImageId,
      assetVersion: PRINTIFY_ASSET_VERSION,
      normalizedStoragePath,
      reused: true,
    };
  }

  const storage = input.storage ?? getStorage();
  const source = await storage.getBuffer(input.designStoragePath);
  const normalized = await normalizePrintifyArtwork(source);
  await storage.putBuffer(normalizedStoragePath, normalized.buffer, "image/png");

  const imageId = await ensurePrintifyImage({
    client: input.client,
    designStoragePath: normalizedStoragePath,
    cachedImageId: null,
    storage,
    publicBaseUrl: input.publicBaseUrl,
  });

  return {
    imageId,
    assetVersion: PRINTIFY_ASSET_VERSION,
    normalizedStoragePath,
    reused: false,
  };
}
```

If required for typing, widen `EnsurePrintifyImageInput.storage` in `src/lib/printify/product.ts` from `ReturnType<typeof getStorage>` to `Pick<StorageProvider, "getBuffer">`; behavior must not change.

- [ ] **Step 5: Generate Prisma Client and run resolver/product tests**

Run:

```bash
pnpm exec prisma validate
pnpm run db:generate
pnpm exec tsx --test src/lib/printify/publish-image.test.ts src/lib/printify/product.test.ts
```

Expected: Prisma validation/generation succeed; resolver and existing upload tests PASS.

- [ ] **Step 6: Commit only this task's schema hunk and files**

Because `prisma/schema.prisma` contains unrelated modifications, inspect and stage only the two new Printify fields:

```bash
git diff -- prisma/schema.prisma
git add -p prisma/schema.prisma
git add prisma/migrations/20260826231000_printify_normalized_asset_version/migration.sql
git add src/lib/printify/publish-image.ts src/lib/printify/publish-image.test.ts
git diff --cached --check
git diff --cached --name-only
git commit -m "feat(printify): version normalized image uploads"
```

The staged name list must not contain Gmail, mailbox, catalog-queue, or commercial-refresh files.

---

### Task 3: Make placement independent of source image aspect ratio

**Files:**

- Modify: `src/lib/printify/placement-profile.ts` in `PrintifyPlacementDesign` and `buildPrintifyPlacementData()`
- Modify: `src/lib/printify/placement-profile.test.ts`

**Interfaces:**

- Consumes: print area plus resolved garment metadata.
- Produces: the existing `PlacementData | null` interface.
- `buildPrintifyPlacementData()` no longer needs design dimensions. Remove `PrintifyPlacementDesign` and the `design` input property, then update all callers.

- [ ] **Step 1: Replace the aspect-ratio-hiding fixture with the production regression**

Add a `DESIGN_4500_X_5400` regression call before removing the input and assert that V-neck still produces the approved normalized payload:

```ts
test("does not derive V-neck vertical placement from a 4500 x 5400 source", () => {
  const placementData = buildPrintifyPlacementData({
    printArea: PRINT_AREA,
    design: { widthPx: 4500, heightPx: 5400 },
    product: { blueprintTitle: "Ladies' V-Neck T-Shirt" },
  });
  assert.ok(placementData);

  const payload = buildPrintifyProductPayload({
    title: "V-neck regression",
    description: "",
    blueprintId: 972,
    printProviderId: 39,
    variantIds: [78513],
    imageId: "normalized-image",
    placementData,
    printAreaByView: { front: PRINT_AREA },
  }) as PrintifyPayloadFixture;

  assert.deepEqual(readFrontImage(payload), {
    id: "normalized-image",
    x: 0.37,
    y: 0.325,
    scale: 0.65,
    angle: 0,
  });
});
```

Expected before implementation: FAIL because `y` is derived from 5400 / 4500.

- [ ] **Step 2: Run the focused test and confirm the regression**

Run:

```bash
pnpm exec tsx --test src/lib/printify/placement-profile.test.ts
```

Expected: FAIL with actual V-neck `y` above `0.325`.

- [ ] **Step 3: Replace source-ratio height with normalized print-area height**

Implement:

```ts
const widthMm = input.printArea.widthMm * profile.scale;
const heightMm = input.printArea.heightMm * profile.scale;

const placement: Placement = {
  xMm: input.printArea.widthMm * profile.left,
  yMm: input.printArea.heightMm * profile.top,
  widthMm,
  heightMm,
  rotationDeg: 0,
  lockAspect: true,
  placementMode: "preserve",
  mirrored: false,
  presetKey: `printify-${garment.toLowerCase().replaceAll(" ", "-")}`,
};
```

Remove the design argument from both worker call sites. Keep unknown-garment fallback behavior and preservation of non-front placement views unchanged.

- [ ] **Step 4: Assert all six approved rows and production print-area behavior**

For each garment, assert Width/Height in inches against the 14 x 16 fixture and exact serialized coordinates:

```ts
const expected = [
  ["T-Shirt", 11.76, 13.44, 0.4735, 0.42, 0.84],
  ["Comfort Colors", 10.92, 12.48, 0.5, 0.39, 0.78],
  ["V-Neck", 9.1, 10.4, 0.37, 0.325, 0.65],
  ["Long Sleeve", 12.04, 13.76, 0.5481, 0.43, 0.86],
  ["Sweatshirt", 11.62, 13.28, 0.4625, 0.415, 0.83],
  ["Hoodie", 7.28, 8.32, 0.4507, 0.26, 0.52],
] as const;
```

Also use `{ widthMm: 227, heightMm: 258.3 }` and assert V-neck remains exactly `{ x: 0.37, y: 0.325, scale: 0.65 }`.

- [ ] **Step 5: Run placement and product serialization tests**

Run:

```bash
pnpm exec tsx --test src/lib/printify/placement-profile.test.ts src/lib/printify/product.test.ts
```

Expected: all six profiles PASS, back-view preservation PASS, unknown garment returns null, and existing product payload tests remain green.

- [ ] **Step 6: Commit the placement task**

```bash
git add src/lib/printify/placement-profile.ts src/lib/printify/placement-profile.test.ts
git commit -m "fix(printify): apply exact normalized placement profiles"
```

---

### Task 4: Integrate normalized images into both publish branches

**Files:**

- Modify: `src/lib/publish/worker.ts`
- Modify: `src/lib/publish/worker.test.ts`

**Interfaces:**

- Consumes: `ensureVersionedPrintifyImage()` and Prisma fields from Task 2; aspect-independent placement from Task 3.
- Produces: the existing single `imageId` or paired `imageGroups` consumed by Printify product create/update.
- Does not modify: `src/lib/mockup/generation.ts`, Shopify modules, color grouping modules, or generic `ensurePrintifyImage()` call sites outside publish.

- [ ] **Step 1: Add failing source-contract tests for publish-only resolution**

Update worker source tests to require:

```ts
assert.match(source, /ensureVersionedPrintifyImage/);
assert.match(source, /printifyAssetVersion:\s*resolved\.assetVersion/);
assert.doesNotMatch(shopifySource, /ensureVersionedPrintifyImage/);
assert.doesNotMatch(mockupGenerationSource, /ensureVersionedPrintifyImage/);
```

For both pair branches, assert that light and dark calls pass their own `design.id`, `storagePath`, `printifyImageId`, and `printifyAssetVersion`. Assert product create/update occurs only after both calls succeed.

For the single branch, assert the normalized image is resolved before product create/update and that no raw `designPath` fallback reaches `publishToPrintify()`.

- [ ] **Step 2: Run worker tests and confirm missing integration**

Run:

```bash
pnpm exec tsx --test src/lib/publish/worker.test.ts
```

Expected: FAIL because the worker still calls `ensurePrintifyImage()` directly.

- [ ] **Step 3: Add worker-local persistence helpers**

Add top-level static import for `ensureVersionedPrintifyImage`. Implement focused helpers so both publish branches share persistence behavior:

```ts
async function resolveDraftDesignPrintifyImage(input: {
  client: PrintifyClient;
  draftDesign: {
    id: string;
    printifyImageId: string | null;
    printifyAssetVersion: number;
    design: { id: string; storagePath: string };
  };
}): Promise<string> {
  const resolved = await ensureVersionedPrintifyImage({
    client: input.client,
    designId: input.draftDesign.design.id,
    designStoragePath: input.draftDesign.design.storagePath,
    cachedImageId: input.draftDesign.printifyImageId,
    cachedAssetVersion: input.draftDesign.printifyAssetVersion,
  });

  await prisma.wizardDraftDesign.update({
    where: { id: input.draftDesign.id },
    data: {
      printifyImageId: resolved.imageId,
      printifyAssetVersion: resolved.assetVersion,
    },
  });
  return resolved.imageId;
}
```

Add the equivalent legacy `WizardDraft` helper for drafts without a `WizardDraftDesign`. Cache updates happen only after `ensureVersionedPrintifyImage()` resolves.

- [ ] **Step 4: Replace paired image upload in both worker branches**

Replace each light/dark `ensurePrintifyImage()` plus raw image-ID update with the shared helper. Preserve this order:

```text
exact variant-limit assertion
first-external-write marker
resolve and persist light normalized image
resolve and persist dark normalized image
buildPairedPrintifyImageGroups
Printify product create/update
```

If dark resolution fails, the already-uploaded light cache may remain reusable, but no product create/update call may run with only one side.

- [ ] **Step 5: Resolve and persist normalized single images**

For single-design listings:

1. Resolve the `WizardDraftDesign` cache when present; otherwise resolve the legacy `WizardDraft` cache.
2. Build one image group covering every variant represented in the outgoing `variants[]` payload:

```ts
const allPayloadVariantIds =
  printifyVariantsPayload?.map((variant) => variant.id) ?? variantIds;

imageGroups = [
  {
    imageId: normalizedImageId,
    variantIds: allPayloadVariantIds,
  },
];
```

3. Pass `imageGroups` to legacy create/update so `src/lib/publish/printify.ts` never uploads the raw `designPath`.
4. In the Shopify-channel resolver, keep returning `imageId: normalizedImageId` and leave `imageGroups` undefined for single design.

- [ ] **Step 6: Prevent product persistence from overwriting pair caches**

Change `publishExistingPrintifyDraftProduct()` so it no longer calls `ensurePrintifyImage()`. It receives already-resolved `imageId`/`imageGroups`. When `imageGroups` represents a pair, persist only `printifyDraftProductId`; per-side image IDs were already persisted on `WizardDraftDesign` rows. When the input is single design, persist both product ID and normalized image ID/version.

Add assertions that neither successful PUT nor 404-create recovery writes an empty string into `printifyImageId`.

- [ ] **Step 7: Keep Shopify and mockup paths unchanged**

Verify `resolveShopifyMockupMedia()`, `publishToShopify()`, and `createMockupJobForDraftDesign()` remain byte-for-byte unchanged in this task. The normalized derivative must never be passed as a Shopify `mockupPath` or mockup composite source.

- [ ] **Step 8: Run worker, grouping, placement, and resolver tests**

Run:

```bash
pnpm exec tsx --test \
  src/lib/publish/worker.test.ts \
  src/lib/publish/variant-groups.test.ts \
  src/lib/printify/publish-image.test.ts \
  src/lib/printify/placement-profile.test.ts \
  src/lib/printify/product.test.ts
```

Expected: all focused tests PASS; pair grouping still assigns every catalog variant exactly once; Shopify source contracts remain unchanged.

- [ ] **Step 9: Commit the publish integration**

```bash
git add src/lib/publish/worker.ts src/lib/publish/worker.test.ts
git diff --cached --check
git commit -m "fix(printify): publish normalized light and dark artwork"
```

---

### Task 5: Run the complete local verification boundary

**Files:**

- Verify only; no additional production or provider writes.

**Interfaces:**

- Consumes: Tasks 1-4.
- Produces: evidence that the focused Printify behavior, Prisma schema, and application build are valid while unrelated dirty changes remain isolated.

- [ ] **Step 1: Run every focused Printify test**

```bash
pnpm exec tsx --test \
  src/lib/printify/artwork-normalizer.test.ts \
  src/lib/printify/publish-image.test.ts \
  src/lib/printify/placement-profile.test.ts \
  src/lib/printify/product.test.ts \
  src/lib/publish/variant-groups.test.ts \
  src/lib/publish/worker.test.ts
```

Expected: PASS with zero failed tests.

- [ ] **Step 2: Validate Prisma artifacts**

```bash
pnpm exec prisma validate
pnpm run db:generate
```

Expected: both commands exit zero.

- [ ] **Step 3: Run formatting checks only on task files**

```bash
pnpm exec biome check \
  src/lib/printify/artwork-normalizer.ts \
  src/lib/printify/artwork-normalizer.test.ts \
  src/lib/printify/publish-image.ts \
  src/lib/printify/publish-image.test.ts \
  src/lib/printify/placement-profile.ts \
  src/lib/printify/placement-profile.test.ts \
  src/lib/publish/worker.ts \
  src/lib/publish/worker.test.ts
```

Expected: exit zero. If formatting changes are required, run Biome only on these paths and rerun the focused tests.

- [ ] **Step 4: Build the application**

```bash
pnpm run build
```

Expected: successful Next.js production build. If repository-wide baseline errors unrelated to these files appear, record the exact boundary and do not alter unrelated code.

- [ ] **Step 5: Audit the final diff and commit scope**

```bash
git diff --check
git status --short
git log --oneline --decorate -8
```

Expected task scope:

```text
src/lib/printify/artwork-normalizer.ts
src/lib/printify/artwork-normalizer.test.ts
src/lib/printify/publish-image.ts
src/lib/printify/publish-image.test.ts
src/lib/printify/placement-profile.ts
src/lib/printify/placement-profile.test.ts
src/lib/publish/worker.ts
src/lib/publish/worker.test.ts
prisma/schema.prisma (two Printify field hunks only)
prisma/migrations/20260826231000_printify_normalized_asset_version/migration.sql
```

Unrelated Gmail, mailbox, catalog queue, commercial refresh, store config, and existing migration changes must remain unstaged and uncommitted by this implementation.

## Post-Implementation Rollout Checklist

These steps require separate deployment and provider-write authorization. They are not part of local implementation execution.

1. Deploy the migration and application build.
2. Publish a new non-production-facing V-neck test pair.
3. Read the resulting Printify product and verify:
   - two `print_areas`
   - distinct light/dark image IDs
   - Sport Grey and White on the light image
   - Black, Heather Navy, Purple, and Azalea on the dark image
   - front image `{ x: 0.37, y: 0.325, scale: 0.65, angle: 0 }`
   - uploaded image metadata `4200 x 4800`
4. Open the Printify editor and visually inspect both a light and dark color.
5. Confirm no Shopify product media, mockup position, or composition changed.
6. Request explicit authorization before updating existing product `6a8d79081602e0f09503ac4a`.
