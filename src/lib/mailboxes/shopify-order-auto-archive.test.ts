import { describe, expect, it, vi } from "vitest";
import {
  enqueueShopifyOrderArchiveOperations,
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

describe("Shopify order Archive operation creation", () => {
  it("deduplicates threads, queues found conversations, and counts missing conversations", async () => {
    const findConversations = vi.fn().mockResolvedValue([
      {
        id: "conversation-1",
        gmailThreadId: "thread-1",
        lastActivityAt: new Date("2026-08-18T08:00:00.000Z"),
      },
    ]);
    const createArchive = vi.fn().mockResolvedValue(undefined);

    await expect(enqueueShopifyOrderArchiveOperations({
      mailboxId: "mailbox-1",
      gmailThreadIds: ["thread-1", "thread-1", "thread-missing"],
      trigger: "SHOPIFY_ORDER_BACKFILL",
    }, { findConversations, createArchive })).resolves.toEqual({
      requested: 2,
      queued: 1,
      missing: 1,
    });

    expect(findConversations).toHaveBeenCalledWith({
      mailboxId: "mailbox-1",
      gmailThreadIds: ["thread-1", "thread-missing"],
    });
    expect(createArchive).toHaveBeenCalledWith({
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      actorUserId: null,
      gmailThreadId: "thread-1",
      lastActivityAt: new Date("2026-08-18T08:00:00.000Z"),
      trigger: "SHOPIFY_ORDER_BACKFILL",
    });
  });
});
