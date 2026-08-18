import { describe, expect, it, vi } from "vitest";
import {
  parseShopifyOrderAutoArchiveBackfillArgs,
  runShopifyOrderAutoArchiveBackfill,
  type ShopifyOrderAutoArchiveBackfillDeps,
  type ShopifyOrderAutoArchiveBackfillOptions,
} from "./shopify-order-auto-archive-backfill";

const target = {
  storeId: "store-1",
  shopifyDomain: "threadsmuse.myshopify.com",
  mailboxIds: ["mailbox-1"],
};

const conversations = [
  {
    id: "conversation-order",
    subject: "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
    gmailThreadId: "thread-order",
    lastActivityAt: new Date("2026-08-18T00:00:00Z"),
  },
  {
    id: "conversation-partial",
    subject: "[ThreadsMuse Shop] Order #TM30584 placed by Amanda Christensen",
    gmailThreadId: "thread-partial",
    lastActivityAt: new Date("2026-08-18T00:01:00Z"),
  },
  {
    id: "conversation-case",
    subject: "[threadsmuse] Order #TM30585 placed by Amanda Christensen",
    gmailThreadId: "thread-case",
    lastActivityAt: new Date("2026-08-18T00:02:00Z"),
  },
];

function options(overrides: Partial<ShopifyOrderAutoArchiveBackfillOptions> = {}) {
  return {
    storeId: "store-1",
    mailboxId: null,
    all: false,
    apply: false,
    limit: 500,
    ...overrides,
  } satisfies ShopifyOrderAutoArchiveBackfillOptions;
}

function deps(
  overrides: Partial<ShopifyOrderAutoArchiveBackfillDeps> = {},
): ShopifyOrderAutoArchiveBackfillDeps {
  return {
    findTargets: vi.fn().mockResolvedValue([target]),
    getShopifyStoreName: vi.fn().mockResolvedValue("ThreadsMuse"),
    persistShopifyStoreName: vi.fn().mockResolvedValue(undefined),
    findInboxConversations: vi.fn().mockResolvedValue(conversations),
    enqueueArchives: vi.fn().mockResolvedValue({ requested: 1, queued: 1, missing: 0 }),
    ...overrides,
  };
}

describe("Shopify order auto-archive backfill parser", () => {
  it("defaults to a scoped dry-run", () => {
    expect(
      parseShopifyOrderAutoArchiveBackfillArgs(["--store-id", "cmptiehgx0006qizscyacyfa3"]),
    ).toEqual({
      storeId: "cmptiehgx0006qizscyacyfa3",
      mailboxId: null,
      all: false,
      apply: false,
      limit: 500,
    });
  });

  it("allows apply only with an explicit store, mailbox, or all scope", () => {
    expect(() => parseShopifyOrderAutoArchiveBackfillArgs(["--apply"])).toThrow(
      "apply_requires_store_id_mailbox_id_or_all",
    );
    expect(
      parseShopifyOrderAutoArchiveBackfillArgs(["--all", "--apply", "--limit", "100"]),
    ).toMatchObject({ all: true, apply: true, limit: 100 });
  });

  it("rejects ambiguous and invalid arguments", () => {
    expect(() =>
      parseShopifyOrderAutoArchiveBackfillArgs([
        "--store-id",
        "store-1",
        "--mailbox-id",
        "mailbox-1",
      ]),
    ).toThrow("conflicting_scope");
    expect(() =>
      parseShopifyOrderAutoArchiveBackfillArgs(["--all", "--store-id", "store-1"]),
    ).toThrow("conflicting_scope");
    expect(() => parseShopifyOrderAutoArchiveBackfillArgs(["--limit", "0"])).toThrow(
      "limit_must_be_positive_integer",
    );
    expect(() => parseShopifyOrderAutoArchiveBackfillArgs(["--unknown"])).toThrow(
      "unknown_argument",
    );
  });
});

describe("Shopify order auto-archive backfill service", () => {
  it("dry-runs exact matching without writes or queue operations", async () => {
    const serviceDeps = deps();

    await expect(runShopifyOrderAutoArchiveBackfill(options(), serviceDeps)).resolves.toEqual({
      stores: 1,
      mailboxes: 1,
      examined: 3,
      matched: 1,
      queued: 0,
      failed: 0,
      dryRun: true,
    });
    expect(serviceDeps.getShopifyStoreName).toHaveBeenCalledWith({
      storeId: "store-1",
      shopifyDomain: "threadsmuse.myshopify.com",
    });
    expect(serviceDeps.findInboxConversations).toHaveBeenCalledWith({
      mailboxId: "mailbox-1",
      limit: 500,
    });
    expect(serviceDeps.persistShopifyStoreName).not.toHaveBeenCalled();
    expect(serviceDeps.enqueueArchives).not.toHaveBeenCalled();
  });

  it("persists the Shopify name before queuing matching backfill archives", async () => {
    const serviceDeps = deps();
    const persist = serviceDeps.persistShopifyStoreName as ReturnType<typeof vi.fn>;
    const enqueue = serviceDeps.enqueueArchives as ReturnType<typeof vi.fn>;

    await expect(
      runShopifyOrderAutoArchiveBackfill(options({ apply: true }), serviceDeps),
    ).resolves.toMatchObject({
      stores: 1,
      mailboxes: 1,
      examined: 3,
      matched: 1,
      queued: 1,
      failed: 0,
      dryRun: false,
    });
    expect(persist).toHaveBeenCalledWith("store-1", "ThreadsMuse");
    expect(enqueue).toHaveBeenCalledWith({
      mailboxId: "mailbox-1",
      gmailThreadIds: ["thread-order"],
      trigger: "SHOPIFY_ORDER_BACKFILL",
    });
    expect(persist.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);
  });

  it("reports a store failure without expanding beyond the selected scope", async () => {
    const getShopifyStoreName = vi.fn().mockRejectedValue(new Error("shopify_unavailable"));
    const serviceDeps = deps({ getShopifyStoreName });

    await expect(
      runShopifyOrderAutoArchiveBackfill(options({ storeId: "store-1" }), serviceDeps),
    ).resolves.toEqual({
      stores: 1,
      mailboxes: 1,
      examined: 0,
      matched: 0,
      queued: 0,
      failed: 1,
      dryRun: true,
    });
    expect(getShopifyStoreName).toHaveBeenCalledTimes(1);
    expect(serviceDeps.findInboxConversations).not.toHaveBeenCalled();
    expect(serviceDeps.persistShopifyStoreName).not.toHaveBeenCalled();
    expect(serviceDeps.enqueueArchives).not.toHaveBeenCalled();
  });
});
