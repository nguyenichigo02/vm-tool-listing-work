# Verification — Two Broad-Niche POD Designs

Verified: 2026-08-13

## Deliverables

| File | Dimensions | Pixel format | Alpha range | Intended garment |
| --- | ---: | --- | --- | --- |
| `solo-branch-society-dark.png` | 4500 × 5400 | RGBA | 0–255 | Black, navy, forest, charcoal |
| `solo-branch-society-light.png` | 4500 × 5400 | RGBA | 0–255 | White, natural, sand, light gray |
| `center-found-chaos-pending-dark.png` | 4500 × 5400 | RGBA | 0–255 | Black, navy, charcoal |
| `center-found-chaos-pending-light.png` | 4500 × 5400 | RGBA | 0–255 | White, natural, sand, light gray |

All four final files are portrait 5:6 PNGs with fully transparent and fully opaque pixels. Generator-resolution masters are preserved under `source-masters/`; the root-level files are Lanczos-upscaled production exports.

## Visual inspection

### Solo Branch Society

- Required copy is legible: `SOLO BRANCH`, `SOCIETY`, `SMALL TEAM · FULL AUTHORITY`.
- One dominant leaf, one four-point star and one seed/shield base emblem establish the approved botanical-collegiate identity.
- Dark and light variants retain the same hierarchy and silhouette.
- The branch includes small supporting leaves in addition to the one dominant leaf. This is a minor deviation from the strict phrase “exactly one large leaf,” but it does not change the single-branch concept.

### Center Found, Chaos Pending

- Required headlines are legible: `CENTER FOUND` and `CHAOS PENDING`.
- Three masses are labeled `m₁`, `m₂`, `m₃`; vectors converge on the offset center crosshair labeled `rCM`.
- The equation panel represents `Σmᵢrᵢ / Σmᵢ`.
- Extra vector labels `r₁`, `r₂`, `r₃` improve the technical reading and are not marketing copy.
- Dark and light variants retain the same hierarchy and silhouette.

## Transparency correction

The two light colorways initially arrived as RGB files with a baked checkerboard. Their RGB artwork was retained, while the matching dark master alpha masks were applied to restore real transparency. Final metadata confirms `rgba`, `hasAlpha: yes`, and alpha extrema `0–255` for every deliverable.

## Commercial caveats

- These are original-first design directions, not trademark or copyright clearance.
- Before listing, run exact and similar phrase searches in the target marketplace and the official USPTO database.
- Order a sample print before scaling paid traffic; fine technical lines on the physics graphic need physical-print validation.
