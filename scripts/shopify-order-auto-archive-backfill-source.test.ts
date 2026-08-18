import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("scripts/backfill-shopify-order-auto-archive.ts", "utf8");
const serviceSource = readFileSync("src/lib/mailboxes/shopify-order-auto-archive-backfill.ts", "utf8");

describe("Shopify order auto-archive backfill CLI source contract", () => {
  it("uses static imports and defaults to the safe parser path", () => {
    expect(source).toContain('import "dotenv/config";');
    expect(source).toContain('from "@/lib/mailboxes/shopify-order-auto-archive-backfill"');
    expect(source).toContain("parseShopifyOrderAutoArchiveBackfillArgs(argv)");
    expect(source).toContain("runShopifyOrderAutoArchiveBackfill(options)");
    expect(source).toContain("process.argv.slice(2)");
    expect(source).toContain("pathToFileURL");
    expect(source).not.toContain("import(");
  });

  it("keeps apply behind the parser gate and never calls Gmail directly", () => {
    expect(source).not.toContain("--apply");
    expect(source).not.toContain("gmail-client");
    expect(source).not.toContain("archiveThread");
    expect(source).toContain("prisma.$disconnect()");
  });

  it("refreshes the canonical Shopify name and uses the queued archive path", () => {
    expect(serviceSource).toContain("getDecryptedTokens");
    expect(serviceSource).toContain("new ShopifyClient");
    expect(serviceSource).toContain(".getShop()");
    expect(serviceSource).toContain('shopifyShopId: { not: null }');
    expect(serviceSource).toContain('type: "INBOX", state: "ACTIVE"');
    expect(serviceSource).toContain('trigger: "SHOPIFY_ORDER_BACKFILL"');
    expect(serviceSource).not.toContain("gmail-client");
    expect(serviceSource).not.toContain("archiveThread");
  });
});
