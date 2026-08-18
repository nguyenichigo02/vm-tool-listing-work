import { describe, expect, it } from "vitest";
import { normalizeShopifyStoreName } from "./store-name";

describe("normalizeShopifyStoreName", () => {
  it("normalizes Shopify names without changing case", () => {
    expect(normalizeShopifyStoreName("  ThreadsMuse  ")).toBe("ThreadsMuse");
    expect(normalizeShopifyStoreName("ＴｈｒｅａｄｓＭｕｓｅ")).toBe("ThreadsMuse");
  });

  it("rejects an empty Shopify name", () => {
    expect(() => normalizeShopifyStoreName("   ")).toThrow("shopify_store_name_missing");
  });
});
