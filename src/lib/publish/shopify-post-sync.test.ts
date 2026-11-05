import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  assertShopifyVariantMedia,
  findOwnedMediaByColor,
  resolveActualOrderedSizes,
} from "./shopify-post-sync";

describe("resolveActualOrderedSizes", () => {
  it("orders the sizes actually present in Printify using apparel order", () => {
    assert.deepEqual(
      resolveActualOrderedSizes(
        ["XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL"],
        ["S", "M", "L", "XL", "2XL", "3XL", "4XL"],
      ),
      ["S", "M", "L", "XL", "2XL", "3XL", "4XL"],
    );
  });

  it("sorts sizes canonically regardless of Printify source order", () => {
    assert.deepEqual(
      resolveActualOrderedSizes(
        ["2XL", "3XL", "4XL", "5XL", "L", "M", "S", "XL", "XS"],
        ["2XL", "3XL", "4XL", "L", "M", "S", "XL", "XS", "5XL"],
      ),
      ["XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL"],
    );
  });
});

describe("Shopify post-sync repair source contract", () => {
  const source = readFileSync(new URL("./shopify-post-sync.ts", import.meta.url), "utf8");

  it("infers option semantics from SKU-selected options instead of labels", () => {
    assert.match(source, /inferSemanticOptions/);
    assert.match(source, /expectedBySku/);
    assert.match(source, /selectedOptions\.find/);
    assert.match(source, /sameValue\(selected\.value,\s*expected\.colorName\)/);
    assert.match(source, /sameValue\(selected\.value,\s*expected\.size\)/);
  });

  it("renames swapped Color and Size options through a temporary option name", () => {
    assert.match(source, /TEMP_SIZE_OPTION_NAME/);
    assert.match(source, /productOptionUpdate/);
    assert.match(source, /name:\s*"Color"/);
    assert.match(source, /name:\s*"Size"/);
  });

  it("reorders Color first and attaches media by variant color", () => {
    assert.match(source, /productOptionsReorder/);
    assert.match(source, /ProductVariantsBulkInput/);
    assert.match(source, /productVariantsBulkUpdate/);
    assert.match(source, /reorderPrimaryMedia/);
    assert.match(source, /productReorderMedia/);
  });

  it("verifies option semantics and variant media after repair", () => {
    assert.match(source, /assertShopifyOptions/);
    assert.match(source, /assertShopifyVariantMedia/);
    assert.match(source, /assertShopifyMediaGallery/);
    assert.match(source, /Shopify option 1 must be Color/);
    assert.match(source, /has no media/);
  });

  it("orders actual Printify sizes using the shared apparel size sequence", () => {
    assert.match(source, /resolveActualOrderedSizes\(/);
    assert.match(source, /orderApparelSizes\(actualSizes\)/);
  });

  it("emits phase changes at the actual post-sync step boundaries", () => {
    const repairingIndex = source.indexOf('onPhaseChange?.("REPAIRING_OPTIONS")');
    const repairCallIndex = source.indexOf("await repairShopifyOptionSemantics(", repairingIndex);
    const mediaIndex = source.indexOf('onPhaseChange?.("SYNCING_MEDIA")', repairCallIndex);
    const mediaCallIndex = source.indexOf("await syncShopifyVariantMedia(", mediaIndex);
    const galleryIndex = source.indexOf('onPhaseChange?.("REORDERING_GALLERY")', mediaCallIndex);
    const galleryCallIndex = source.indexOf("await reorderShopifyMediaGallery(", galleryIndex);
    const verifyingIndex = source.indexOf('onPhaseChange?.("VERIFYING")', galleryCallIndex);
    const verifyCallIndex = source.indexOf("assertShopifyMediaGallery(", verifyingIndex);

    assert.ok(repairingIndex > -1, "should mark option repair before option repair starts");
    assert.ok(repairCallIndex > repairingIndex, "option repair should run after REPAIRING_OPTIONS");
    assert.ok(mediaIndex > repairCallIndex, "media phase should start after option repair");
    assert.ok(mediaCallIndex > mediaIndex, "media sync should run after SYNCING_MEDIA");
    assert.ok(galleryIndex > mediaCallIndex, "gallery phase should start after media sync");
    assert.ok(
      galleryCallIndex > galleryIndex,
      "gallery reorder should run after REORDERING_GALLERY",
    );
    assert.ok(verifyingIndex > galleryCallIndex, "verify phase should start after gallery reorder");
    assert.ok(
      verifyCallIndex > verifyingIndex,
      "final gallery assertion should run after VERIFYING",
    );
  });
});

describe("media ownership (Printify images must not count as ours)", () => {
  const title = "A Needle in a Hay Skein. T-shirt";
  const printifyMedia = { id: "prt-black", alt: "" };
  const ourBlack = { id: "our-black", alt: `${title} - Black` };

  it("ignores Printify media even when it is attached to the variant", () => {
    const owned = findOwnedMediaByColor(
      { media: { nodes: [printifyMedia] } },
      ["Black", "Forest"],
      title,
    );
    assert.equal(owned.size, 0, "empty-alt Printify media is not ours, so ours gets uploaded");
  });

  it("recognises our media by exact alt, ignoring case and spacing", () => {
    const owned = findOwnedMediaByColor(
      {
        media: {
          nodes: [printifyMedia, { id: "our-black", alt: ` ${title.toUpperCase()} - black ` }],
        },
      },
      ["Black", "Forest"],
      title,
    );
    assert.equal(owned.get("black"), "our-black");
    assert.equal(owned.has("forest"), false);
  });

  it("does not match media written for a different product title", () => {
    const owned = findOwnedMediaByColor(
      { media: { nodes: [{ id: "x", alt: "Other Tee - Black" }] } },
      ["Black"],
      title,
    );
    assert.equal(owned.size, 0);
  });

  const expected = new Map([["SKU-1", { sku: "SKU-1", colorName: "Black", size: "M" }]]);
  const productWith = (media: { id: string; alt: string }) =>
    ({
      id: "p",
      options: [],
      media: { nodes: [media] },
      variants: {
        nodes: [
          {
            id: "v1",
            sku: "SKU-1",
            selectedOptions: [
              { name: "Color", value: "Black" },
              { name: "Size", value: "M" },
            ],
            media: { nodes: [media] },
          },
        ],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    }) as never;

  it("verify fails when a variant still points at Printify media", () => {
    assert.throws(
      () => assertShopifyVariantMedia(productWith(printifyMedia), expected, title),
      /not MockupAI's for color Black/,
    );
  });

  it("verify passes when the variant points at our media", () => {
    assert.doesNotThrow(() => assertShopifyVariantMedia(productWith(ourBlack), expected, title));
  });
});
