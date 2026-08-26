# Printify Normalized Artwork Placement Design

Date: 2026-08-26
Status: Approved for planning
Scope: Printify artwork upload and placement only. Shopify mockup assets, composition, and placement remain unchanged.

## Problem

The Printify publish flow correctly selects separate light and dark design images, but it does not fully honor the approved Printify placement measurements.

Production evidence from draft `cmt8kgo65007klizslwnql5qm` and Printify product `6a8d79081602e0f09503ac4a` showed:

- the product has two Printify `print_areas`, one for the light design and one for the dark design
- Sport Grey and White use the light design
- Black, Heather Navy, Purple, and Azalea use the dark design
- the V-neck profile sends `scale = 0.65` and `x = 0.37`, which match the approved Scale and Left values
- the live product sends `y = 0.3427` instead of the approved `0.325`
- both uploaded source images are `4500 x 5400`, a `5:6` canvas
- the approved Width and Height measurements use a `7:8` canvas
- the visible alpha content occupies only `4426 x 3165`, with 2201 transparent pixels below it

The current placement builder derives height and vertical center from the uploaded file aspect ratio. As a result, a V-neck width of 9.10 inches produces an effective height of about 10.92 inches instead of 10.40 inches. Embedded transparent padding also makes the visible artwork appear incorrectly sized in the Printify editor.

## Goals

- Make every future Printify upload use a deterministic `7:8` transparent canvas.
- Preserve artwork pixels without non-uniform stretching.
- Make all six approved Printify profiles serialize to their exact Scale, Left, and Top values.
- Preserve separate light and dark artwork assignment by color.
- Reuse normalized Printify uploads safely across publish retries.
- Keep all Shopify mockup assets, generated mockups, composite positions, and placement configuration unchanged.

## Non-Goals

- Do not modify the original `Design.storagePath` file.
- Do not normalize files used by Shopify or the mockup generator.
- Do not change color-group classification, `color_group_overrides`, global rules, or automatic color rules.
- Do not automatically mutate already-published Printify products during migration or deployment.
- Do not add a bulk backfill or repair job in this phase.
- Do not distort artwork to force it into the target aspect ratio.

## Approved Placement Contract

The Printify placement contract is:

| Garment | Width | Height | Scale | Left | Top |
| --- | ---: | ---: | ---: | ---: | ---: |
| T-shirt | 11.76 in | 13.44 in | 0.84 | 0.0535 | 0 |
| Comfort Colors | 10.92 in | 12.48 in | 0.78 | 0.11 | 0 |
| V-neck | 9.10 in | 10.40 in | 0.65 | 0.045 | 0 |
| Long Sleeve | 12.04 in | 13.76 in | 0.86 | 0.1181 | 0 |
| Sweatshirt | 11.62 in | 13.28 in | 0.83 | 0.0475 | 0 |
| Hoodie | 7.28 in | 8.32 in | 0.52 | 0.1907 | 0 |

All target Width and Height pairs are proportional to a 14 x 16 inch print canvas. Therefore the Printify API coordinates must be calculated from normalized ratios:

```text
x = left + scale / 2
y = top + scale / 2
```

For V-neck this produces:

```text
x = 0.045 + 0.65 / 2 = 0.37
y = 0 + 0.65 / 2 = 0.325
scale = 0.65
```

The uploaded artwork must have the matching `7:8` aspect ratio so Printify can preserve its aspect ratio while applying one uniform scale value.

## Architecture

Add a Printify-only normalization boundary immediately before Printify image upload:

```text
Original Design
  |-- Shopify and mockup generation: existing source and behavior
  `-- Printify normalization -> versioned Printify upload -> Printify product payload
```

The normalizer returns an in-memory PNG buffer and metadata. It does not overwrite or replace the original design file. The publish worker passes only the normalized output to the Printify upload path.

## Printify Artwork Normalization

The normalized file contract is:

- PNG
- RGBA
- 4200 x 4800 pixels
- 7:8 aspect ratio
- transparent background
- 300 DPI metadata
- no non-uniform scaling

Normalization steps:

1. Decode the original image and ensure an alpha channel.
2. Determine the visible artwork bounds using alpha value `>= 8` so isolated near-transparent noise does not define the content box.
3. Reject an image with no visible alpha content.
4. Crop only outside the detected content bounds.
5. Scale the cropped artwork uniformly using `contain` so it fits within 4200 x 4800.
6. Allow upscaling only when the resulting effective resolution remains at least 300 DPI at the largest approved print size; otherwise fail with an actionable resolution error.
7. Place the result horizontally centered and top-aligned on the transparent output canvas.
8. Encode a deterministic RGBA PNG with 300 DPI metadata.

This removes embedded transparent offsets from the source asset. Printify placement controls then become the only source of top and left positioning.

## Placement Calculation

`buildPrintifyPlacementData()` must stop deriving placement height from `design.heightPx / design.widthPx`.

For a resolved garment profile:

```text
widthMm  = printArea.widthMm  * profile.scale
heightMm = printArea.heightMm * profile.scale
xMm      = printArea.widthMm  * profile.left
yMm      = printArea.heightMm * profile.top
```

The Printify serializer then produces:

```text
x = profile.left + profile.scale / 2
y = profile.top  + profile.scale / 2
scale = profile.scale
angle = 0
```

The result must not depend on the original source image dimensions. The normalized asset provides the required aspect ratio.

## Versioned Printify Image Cache

The current `printifyImageId` fields cannot distinguish legacy original uploads from normalized uploads. Add `printifyAssetVersion` to both cache locations:

- `WizardDraft.printifyAssetVersion`
- `WizardDraftDesign.printifyAssetVersion`

Use a code constant:

```text
PRINTIFY_ASSET_VERSION = 1
```

Reuse rules:

- image ID exists and version equals the current version: reuse it
- image ID is missing or version is old: normalize and upload again
- persist the new image ID and version only after Printify confirms a successful upload
- do not erase the previous image ID when normalization or upload fails
- include the version in the Printify upload filename for diagnosis

This keeps retries idempotent while invalidating legacy `4500 x 5400` uploads.

## Light And Dark Design Pairs

Light and dark designs are normalized independently and retain separate Printify image IDs.

The existing color grouping remains authoritative:

- light color variants use the normalized light image ID
- dark color variants use the normalized dark image ID
- `buildPairedPrintifyImageGroups()` continues to create one Printify `print_area` per image group
- disabled provider variants may remain represented as required by the existing Printify payload contract, but enabled variants must retain the correct light or dark image

No change is made to color-group persistence or the mockup color matching UI.

## Single-Design Compatibility

The legacy single-design branch must use the same normalizer and version rule. It must continue to create one Printify `print_area` for all selected variants.

Paired and single-design flows must call one shared asset resolver so their normalization, upload, caching, and error behavior cannot drift.

## Failure Behavior

- Unsupported or unreadable source: fail before any Printify product create/update call.
- Empty alpha content: fail with a design-specific validation message.
- Insufficient effective resolution: fail before upload and report required versus available resolution.
- Normalization failure: retain the old cached image ID and version.
- Printify upload failure: retain the old cached image ID and version; normal publish retry policy remains responsible for retrying.
- One side of a light/dark pair fails: do not create or update the Printify product with a partial pair.

Logs may include draft ID, draft-design ID, source dimensions, output dimensions, transform version, and Printify image ID. Logs must not include image bytes, credentials, or raw API tokens.

## Existing Published Products

Migration and deployment do not alter existing Printify products. Product `6a8d79081602e0f09503ac4a` will keep its current image IDs and placement until a separately authorized republish or repair operation runs after deployment.

The first repair should be a controlled one-product operation using the normal publish/update path where supported. If the current published-draft lock prevents that path, a separate narrowly scoped repair design is required; this phase must not add a hidden automatic mutation.

## Test Strategy

### Normalizer tests

- A `4500 x 5400` RGBA fixture with large transparent bottom padding produces a `4200 x 4800` RGBA PNG.
- Output content is top-aligned and horizontally centered.
- Visible artwork is not stretched or cropped.
- Near-transparent edge noise below alpha 8 does not define the content bounds.
- Empty transparent input fails before upload.
- Insufficient-resolution input fails with an actionable error.

### Placement tests

- Use a real `4500 x 5400` source fixture so the previous aspect-ratio bug is reproducible.
- Assert exact Width, Height, Scale, Left, and Top for all six garment profiles.
- Assert V-neck serializes to `{ x: 0.37, y: 0.325, scale: 0.65, angle: 0 }`.
- Assert output coordinates do not change when the original source aspect ratio changes.

### Publish worker tests

- Legacy version `0` with an existing image ID forces normalization and a new upload.
- Current version with an image ID reuses the cached upload.
- Failed normalization or upload does not overwrite the existing cache.
- Light and dark inputs produce two image groups with distinct image IDs.
- A partial light/dark upload cannot reach product create/update.
- Single-design publish uses the same normalized resolver.

### Shopify boundary tests

- Shopify sync and mockup generation continue to receive the original storage path.
- Shopify code does not import or call the Printify normalizer.
- Existing Shopify placement and composite tests remain unchanged and pass.

## Rollout And Verification

1. Apply the schema migration without rewriting existing image IDs.
2. Deploy code with `PRINTIFY_ASSET_VERSION = 1`.
3. Publish a new test pair to a non-production-facing Printify draft.
4. GET the Printify product and verify two image groups, expected color assignments, and exact placement coordinates.
5. Open the Printify editor and visually confirm the normalized light and dark artwork.
6. Verify no Shopify product, media, mockup, or placement changed as a side effect.
7. Handle the existing product only after explicit authorization for a one-product republish or repair.

## Accepted Decisions

- Use a Printify-only normalized derivative, never the original Shopify/mockup asset.
- Normalize to 4200 x 4800 RGBA PNG at 300 DPI.
- Remove transparent source offsets and use Printify placement as the source of position.
- Derive vertical center from the approved scale, not the original image aspect ratio.
- Version cached Printify image IDs so existing legacy uploads are invalidated safely.
- Preserve the existing light/dark color grouping implementation.
- Do not automatically repair existing published Printify products.
