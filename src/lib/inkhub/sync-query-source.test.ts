import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("src/lib/inkhub/sync.ts", "utf8");

describe("Inkhub sync query fan-in contract", () => {
  it("preloads listing matches for an order page", () => {
    expect(source).toContain("function preloadListingMatches");
    expect(source).toContain("listingVariant.findMany");
    expect(source).toContain("listing.findMany");
    expect(source).toContain("const listingLookup = await preloadListingMatches");
  });
});
