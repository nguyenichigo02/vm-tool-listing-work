# Wizard Fabric-Blend Mockup Design

## Goal

Add a Redbubble-style product preview editor to the existing Wizard custom-mockup flow. When a design and a configured custom mockup are selected, the Wizard automatically places the design in the saved print region, previews it, lets the user adjust placement and scale, and renders a WebP whose artwork follows the mockup's fabric curvature, folds, shadows, and highlights.

The first proof supports one front-view apparel mockup configured with reusable fabric maps. `Apply changes` renders the draft mockup; it does not publish or save a listing.

## Chosen Direction

Use a deterministic, map-driven renderer per `MockupLibraryItem`:

- print mask limits visible ink to the printable fabric surface;
- displacement map bends the design along folds and body curvature;
- shadow map restores fabric shadows over the design;
- highlight map restores raised fibers and highlights over the design.

This direction keeps the source design pixel-stable and makes repeated renders fast and reproducible. The proof does not infer depth with AI and does not call an image-generation service during rendering.

## Non-Goals

- Do not support every existing mockup automatically in the first proof.
- Do not add back, sleeve, socks, backpack, or duffle-bag map packs in the first proof.
- Do not generate or modify artwork with AI.
- Do not change Printify mockup rendering.
- Do not change publish, pricing, product availability, or listing creation.
- Do not replace the current flat compositor for mockups that have no fabric maps.

## User Flow

The proof lives in the existing Wizard mockup preview:

1. The selected draft design and enabled color resolve the current custom mockup source.
2. The design is automatically fitted into the effective composite region using the existing region precedence and Smart Fit fallback.
3. The preview card shows the latest rendered output when one exists; otherwise it shows the source mockup with the design placement overlay.
4. `Edit` opens an inline editor modelled on the observed Redbubble flow:
   - large mockup canvas;
   - drag design to position;
   - scale control;
   - center vertically and horizontally;
   - fabric-blend strength;
   - current source dimensions and output status.
5. `Apply changes` persists only the draft-level placement/render settings, marks the draft mockups stale, queues the existing mockup worker, and keeps the editor open while processing.
6. Completion refreshes the preview card from `MockupImage.compositeUrl`. Failure keeps the last good preview and displays the render error with a retry action.

No control in this flow publishes the listing.

## Library Configuration

The global mockup editor gains a `Fabric blend` section for COMPOSITE mockups. A configured mockup stores four optional map assets:

```ts
type FabricBlendAssets = {
  printMaskPath: string;
  displacementMapPath: string;
  shadowMapPath: string;
  highlightMapPath: string;
};
```

All maps must have the same pixel dimensions as the source mockup. The proof accepts PNG or WebP maps and validates dimensions on upload.

Map semantics:

- print mask: black is hidden, white is printable, gray is partial coverage;
- displacement: neutral gray means no movement, darker/lighter values move pixels along the configured axes;
- shadow: grayscale multiplied over the warped design;
- highlight: grayscale screened over the warped design.

The mockup keeps its existing `compositeRegionPx`. Fabric maps refine rendering inside that region; they do not replace placement.

## Data Model

Add nullable fields to `MockupLibraryItem`:

```prisma
printMaskPath         String? @map("print_mask_path")
displacementMapPath  String? @map("displacement_map_path")
shadowMapPath        String? @map("shadow_map_path")
highlightMapPath     String? @map("highlight_map_path")
fabricBlendDefaults  Json?   @map("fabric_blend_defaults")
```

`fabricBlendDefaults` uses a versioned contract:

```ts
type FabricBlendSettingsV1 = {
  version: 1;
  enabled: boolean;
  strength: number; // 0..100
  displacementX: number; // pixels at source resolution
  displacementY: number;
  shadowOpacity: number; // 0..1
  highlightOpacity: number; // 0..1
  inkOpacity: number; // 0..1
};
```

Add a nullable draft override to `WizardDraftMockupLibraryPick`:

```prisma
fabricBlendOverride Json? @map("fabric_blend_override")
```

The effective settings priority is:

```text
WizardDraftMockupLibraryPick.fabricBlendOverride
  > MockupLibraryItem.fabricBlendDefaults
  > flat compositor
```

## Rendering Architecture

Create a fabric renderer behind the existing worker boundary. The worker continues to own storage paths, status transitions, retries, and `compositeUrl` updates.

Rendering stages:

```text
source design
  -> resize and position in compositeRegionPx
  -> displacement warp
  -> clip with print mask
  -> apply ink opacity
  -> composite onto source mockup
  -> multiply shadow map
  -> screen highlight map
  -> encode WebP
```

The rendering contract must preserve alpha and source artwork colors before the map operations. It must not redraw text or reinterpret artwork.

The existing flat path in `compositeImageOnCustomMockup()` remains the fallback when any required fabric map is absent, invalid, or disabled. A bad map must not make older drafts unrenderable.

The first implementation may use a focused image-processing dependency if Sharp/libvips cannot provide the required displacement operation directly. That dependency runs only in the BullMQ worker and must not enter the browser bundle.

## Wizard Components

Extend the existing mockup UI instead of adding a separate Wizard step:

- `MockupPreviewSection` remains the product/mockup card surface.
- The active COMPOSITE source gains an `Edit` action and render-status indicator.
- The existing placement editor provides drag, resize, rotation, and centering behavior.
- Add a compact `FabricBlendControls` component for enabled state and strength.
- `Apply changes` saves placement and blend overrides together, then triggers regeneration for the affected draft design/mockup only.

The editor must use the selected draft design, not a generic placeholder. Closing without Apply discards local changes.

## API Contracts

Library create/update endpoints accept map uploads or previously stored map paths and return map availability plus defaults. Validation rejects unsupported media, dimension mismatches, and settings outside their ranges.

The draft mockup-pick update accepts:

```ts
{
  placementsByPickId?: Record<string, CompositeRegionPx>;
  fabricBlendOverridesByPickId?: Record<string, FabricBlendSettingsV1 | null>;
}
```

The Apply action uses the existing mockup regeneration boundary. It must target the affected draft design and source instead of regenerating unrelated draft mockups.

Responses never expose raw filesystem paths outside the established `/api/files/` or `compositeUrl` contracts.

## Error Handling

- Missing maps: render with the existing flat compositor and label the preview `Flat blend`.
- Invalid map dimensions: reject library save with a field-specific `400` error.
- Worker render failure: retain the previous completed `compositeUrl`, record `compositeError`, and expose Retry.
- Concurrent Apply: coalesce or supersede older pending renders for the same draft design and source so stale output cannot win.
- Missing design or composite region: keep existing readiness/Smart Fit behavior and show the current actionable error.
- Unsupported displacement dependency/runtime: fail the fabric render explicitly and fall back only when configured to do so; do not silently publish a misleading result.

## Test Strategy

Follow test-first development for each contract.

Unit tests:

- fabric settings validation and effective priority;
- map dimension validation;
- placement plus displacement coordinate calculations;
- print-mask clipping;
- strength `0` matches the flat placement result;
- deterministic output for fixed design, source, maps, and settings;
- missing maps choose the flat compositor;
- stale render results cannot overwrite a newer Apply.

Route/component tests:

- Library editor saves and reloads all map references and defaults;
- Wizard preview shows `Fabric blend` only for configured COMPOSITE sources;
- closing discards local changes;
- Apply saves placement and blend overrides and queues only the affected render;
- success refreshes `compositeUrl`; failure preserves the last good preview.

Fixture-based image assertions use small synthetic assets and pixel/sample assertions rather than brittle full-image snapshots. Add one manual fixture using a real apparel mockup for visual acceptance.

## Manual Acceptance

The proof is accepted when:

1. A configured front-view apparel mockup appears in Wizard preview with the selected design automatically fitted.
2. Moving or scaling the design updates the editor preview.
3. Apply renders a WebP without publishing anything.
4. The output preserves the exact artwork while visible fabric folds, shadows, and highlights continue through the print.
5. Strength `0` visibly matches the current flat compositor and higher strength increases fabric conformity without melting text.
6. Refreshing the Wizard reloads the saved draft placement and blend setting.
7. A mockup without maps continues through the existing flat renderer.

## Rollout

Ship the proof disabled by default except for the one configured test mockup. Existing library items and drafts remain valid because all schema additions are nullable and the renderer keeps its flat fallback. Expand to additional product views only after the first mockup passes visual acceptance.
