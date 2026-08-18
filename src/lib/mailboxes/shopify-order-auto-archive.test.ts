import { describe, expect, it } from "vitest";
import {
  matchShopifyOrderSubject,
  shopifyOrderAutoArchiveEnabled,
  shopifyOrderThreadIds,
} from "./shopify-order-auto-archive";

describe("Shopify order auto-archive matching", () => {
  it("matches the observed ThreadsMuse subject and keeps the order reference", () => {
    expect(
      matchShopifyOrderSubject(
        "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
        "ThreadsMuse",
      ),
    ).toEqual({ orderReference: "TM30583" });
  });

  it.each([
    "[ThreadsMuse US] Order #TM30583",
    "[Thread] Order #TM30583",
    "[threadsmuse] Order #TM30583",
    "Re: [ThreadsMuse] Order #TM30583",
    "[ThreadsMuse] Order #",
  ])("rejects non-strict subject %s", (subject) => {
    expect(matchShopifyOrderSubject(subject, "ThreadsMuse")).toBeNull();
  });

  it("rejects a subject with leading whitespace", () => {
    expect(matchShopifyOrderSubject(" [ThreadsMuse] Order #TM30583", "ThreadsMuse")).toBeNull();
  });

  it("deduplicates matching Gmail thread IDs", () => {
    expect(
      shopifyOrderThreadIds(
        [
          { gmailThreadId: "thread-1", subject: "[ThreadsMuse] Order #TM30583" },
          {
            gmailThreadId: "thread-1",
            subject: "[ThreadsMuse] Order #TM30583 placed by Amanda",
          },
          { gmailThreadId: "thread-2", subject: "Customer support request" },
        ],
        "ThreadsMuse",
      ),
    ).toEqual(new Set(["thread-1"]));
  });

  it("keeps runtime matching enabled unless the emergency switch is exactly true", () => {
    expect(shopifyOrderAutoArchiveEnabled({})).toBe(true);
    expect(
      shopifyOrderAutoArchiveEnabled({
        MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED: "false",
      }),
    ).toBe(true);
    expect(
      shopifyOrderAutoArchiveEnabled({
        MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED: "true",
      }),
    ).toBe(false);
  });
});
