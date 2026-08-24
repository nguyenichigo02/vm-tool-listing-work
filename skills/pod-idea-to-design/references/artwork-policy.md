# Artwork generation and adapter policy

## Production target

Create original front- or back-print artwork with:

- 4500 × 5400 pixel canvas;
- RGBA PNG with genuine transparent pixels;
- centered printable composition and safe transparent padding;
- legible thumbnail silhouette;
- practical line weights and limited detail for the intended print method;
- no garment, person, hanger, room, texture rectangle, or fake checkerboard in
  the production file.

Keep generator-resolution masters in `source-masters/`. Put simulated garment
backgrounds in `previews/`; previews are never production files.

## Universal mode

Choose `universal` only when the same pixels work on both families:

- light: white, natural, sand, light gray;
- dark: black, navy, charcoal, forest.

The artwork must retain all essential contours, fills, negative spaces, and
wording without changing ink colors. A deliberate keyline or self-contained
outline may enable universal mode. Preview the exact production file on one
light and one dark garment.

Output: `design-universal.png`.

## Light/dark pair mode

Choose `light-dark-pair` when at least one essential element would disappear or
lose hierarchy on a garment family, or when the concept intentionally uses
garment-dependent knockout space.

Generate one base image and derive the other through image editing with the base
as the reference. Lock:

- exact wording and letter case;
- character identity, pose, expression, and anatomy;
- object count and relative position;
- silhouette, crop, scale, hierarchy, and negative space;
- placement and canvas dimensions.

Allow only ink/color and necessary contrast-line changes. Minor generator drift
is a QA failure, not a new concept.

Outputs: `design-dark.png` for dark garments and `design-light.png` for light
garments.

## Prompt contract

The canonical prompt must name:

- use case `production artwork`;
- exact text or `no text`;
- one composition mechanic;
- hierarchy and object count;
- art style and print method;
- canvas, placement, padding, and transparent background;
- required palette and contrast behavior;
- exclusions and `doNotCopy` evidence phrases;
- composition-lock instructions for pair mode.

Do not ask the model for broad alternatives inside the final generation prompt.
One prompt equals one locked design.

## Visual QA

Inspect, do not infer from the prompt. Verify:

1. exact text and no extra pseudo-text;
2. required subject, object count, pose, and mechanic;
3. no named IP, brand marks, watermark, or copied signature;
4. no rectangular or checkerboard background;
5. transparent padding and complete, uncropped artwork;
6. readable hierarchy at thumbnail size;
7. strong contrast on required garment previews;
8. pair composition lock when applicable;
9. 4500 × 5400 RGBA output with real alpha;
10. honest limitations such as raster-only, fine detail, or sample-print need.

Regenerate or edit after a failed check. Record every accepted deviation in
`visual-qa.md`; do not silently waive it.

