import { describe, expect, it, vi } from "vitest";
import * as mailboxSyncModule from "../src/lib/mailboxes/sync";
import { backfillMailbox, observedGmailLabelNames, syncMailbox, type MailboxSyncDeps } from "../src/lib/mailboxes/sync";
import type { GmailMessageMetadata } from "../src/lib/mailboxes/types";

function gmailMessage(overrides: Partial<GmailMessageMetadata>): GmailMessageMetadata {
  return {
    uid: BigInt(1),
    uidValidity: BigInt(55),
    gmailMessageId: "gmail-1",
    gmailThreadId: "thread-1",
    rfcMessageId: "<m1@example.com>",
    internalDate: new Date("2026-01-02T00:00:00Z"),
    fromEmail: "customer@example.com",
    flags: [],
    labels: ["\\Inbox"],
    ...overrides,
  };
}

describe("mailbox sync state machine", () => {
  it("preserves safe getmail exit diagnostics while redacting credentials", async () => {
    const runGetmailCommand = (mailboxSyncModule as {
      runGetmailCommand?: (
        configPath: string,
        execute: (...args: unknown[]) => Promise<unknown>,
      ) => Promise<void>;
    }).runGetmailCommand;
    expect(runGetmailCommand).toBeTypeOf("function");
    if (!runGetmailCommand) return;

    const execute = vi.fn().mockRejectedValue(Object.assign(new Error("Command failed"), {
      code: 75,
      stderr: `Delivery rejected\npassword = top-secret\n${"x".repeat(2_000)}`,
    }));

    const failure = await runGetmailCommand(
      "/runtime/configs/mailbox-1.getmailrc",
      execute,
    ).catch((error) => error as Error & { code?: string; reason?: string });

    expect(failure.message).toBe("getmail_delivery_failed");
    expect(failure.code).toBe("75");
    expect(failure.reason).toContain("Delivery rejected");
    expect(failure.reason).toContain("password = [redacted]");
    expect(failure.reason).not.toContain("top-secret");
    expect(failure.reason?.length).toBeLessThanOrEqual(1_000);
  });

  it("does not assign Inbox to a Sent-only message", () => {
    expect(observedGmailLabelNames(gmailMessage({ labels: ["sent"], sourceFolder: "SENT" }))).toEqual(["sent"]);
  });

  it("assigns Inbox from the scan source even when Gmail metadata omits the label", () => {
    expect(observedGmailLabelNames(gmailMessage({ labels: [], sourceFolder: "INBOX" }))).toEqual(["inbox"]);
  });

  it("suppresses observed Inbox labels for auto-archived Shopify order messages", () => {
    expect(observedGmailLabelNames(
      gmailMessage({ labels: ["\\Inbox"], sourceFolder: "INBOX" }),
      { suppressInbox: true },
    )).toEqual([]);
  });

  it("suppresses Inbox persistence and queues Shopify order archive before getmail", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: "ThreadsMuse",
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const matchingMessage = gmailMessage({
      uid: BigInt(42),
      uidValidity: BigInt(9),
      gmailMessageId: "gmail-order-1",
      gmailThreadId: "thread-order-1",
      rfcMessageId: "<order-1@example.com>",
      subject: "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
      sourceFolder: "INBOX",
      labels: ["\\Inbox"],
    });
    const enqueueShopifyOrderArchives = vi.fn().mockResolvedValue({
      requested: 1,
      queued: 1,
      missing: 0,
    });
    const deps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn().mockResolvedValue({ uidValidity: BigInt(9), messages: [matchingMessage] }),
      scanSent: vi.fn().mockResolvedValue({ uidValidity: BigInt(9), messages: [] }),
      loadSkippedSenders: vi.fn().mockResolvedValue(new Set<string>()),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn()
        .mockResolvedValueOnce({ imported: 1, inherited: 0, lastCommittedUid: BigInt(41), responseMetricInputs: [], adminReplyMetricInputs: [] })
        .mockResolvedValueOnce({ imported: 0, inherited: 0, lastCommittedUid: BigInt(42), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      persistAttachments: vi.fn().mockResolvedValue({ available: 0, rejected: 0, failed: 0, scannedMessageIds: ["gmail-order-1"] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn().mockResolvedValue("/runtime/configs/mailbox-1.getmailrc"),
      runGetmail: vi.fn().mockResolvedValue(undefined),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
      autoArchiveEnabled: vi.fn().mockReturnValue(true),
      enqueueShopifyOrderArchives,
    };

    await syncMailbox("mailbox-1", deps);

    const suppression = new Set(["thread-order-1"]);
    expect(deps.persist).toHaveBeenNthCalledWith(1, expect.objectContaining({ suppressInboxThreadIds: suppression }));
    expect(deps.persist).toHaveBeenNthCalledWith(2, expect.objectContaining({ suppressInboxThreadIds: suppression }));
    expect(deps.reconcileInboxState).toHaveBeenNthCalledWith(1, expect.objectContaining({ suppressInboxThreadIds: suppression }));
    expect(deps.reconcileInboxState).toHaveBeenNthCalledWith(2, expect.objectContaining({ suppressInboxThreadIds: suppression }));
    expect(enqueueShopifyOrderArchives).toHaveBeenCalledTimes(1);
    expect(enqueueShopifyOrderArchives).toHaveBeenCalledWith({
      mailboxId: "mailbox-1",
      gmailThreadIds: suppression,
      trigger: "SHOPIFY_ORDER_SUBJECT",
    });
    expect(deps.persist.mock.invocationCallOrder[0]).toBeLessThan(
      enqueueShopifyOrderArchives.mock.invocationCallOrder[0],
    );
    expect(enqueueShopifyOrderArchives.mock.invocationCallOrder[0]).toBeLessThan(
      deps.runGetmail.mock.invocationCallOrder[0],
    );
    expect(deps.persistAttachments).toHaveBeenCalledTimes(2);
    expect(deps.persistAttachments).toHaveBeenNthCalledWith(1, {
      tenantId: "tenant-1",
      mailboxId: "mailbox-1",
      messages: [matchingMessage],
    });
  });

  it.each([
    {
      name: "nonmatching subject",
      shopifyStoreName: "ThreadsMuse",
      autoArchiveEnabled: true,
      subject: "Re: [ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
    },
    {
      name: "disabled switch",
      shopifyStoreName: "ThreadsMuse",
      autoArchiveEnabled: false,
      subject: "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
    },
    {
      name: "null canonical name",
      shopifyStoreName: null,
      shopifyConnected: true,
      autoArchiveEnabled: true,
      subject: "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
    },
  ])("does not queue Shopify archive for $name", async ({ shopifyStoreName, shopifyConnected, autoArchiveEnabled, subject }) => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName,
      shopifyConnected,
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const enqueueShopifyOrderArchives = vi.fn().mockResolvedValue({ requested: 0, queued: 0, missing: 0 });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn().mockResolvedValue({
        uidValidity: BigInt(9),
        messages: [gmailMessage({
          uid: BigInt(42),
          uidValidity: BigInt(9),
          gmailThreadId: "thread-order-1",
          subject,
          sourceFolder: "INBOX",
          labels: ["\\Inbox"],
        })],
      }),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn()
        .mockResolvedValueOnce({ imported: 1, inherited: 0, lastCommittedUid: BigInt(41), responseMetricInputs: [], adminReplyMetricInputs: [] })
        .mockResolvedValueOnce({ imported: 0, inherited: 0, lastCommittedUid: BigInt(42), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn().mockResolvedValue("/runtime/configs/mailbox-1.getmailrc"),
      runGetmail: vi.fn().mockResolvedValue(undefined),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
      autoArchiveEnabled: vi.fn().mockReturnValue(autoArchiveEnabled),
      enqueueShopifyOrderArchives,
    };

    await syncMailbox("mailbox-1", deps);

    expect(enqueueShopifyOrderArchives).not.toHaveBeenCalled();
    if (shopifyConnected) {
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"reason":"shopify_store_name_missing"'));
    }
    errorSpy.mockRestore();
  });

  it("defaults auto-archive to enabled when the emergency disable dependency is omitted", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: "ThreadsMuse",
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const enqueueShopifyOrderArchives = vi.fn().mockResolvedValue({ requested: 1, queued: 1, missing: 0 });
    const deps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn().mockResolvedValue({
        uidValidity: BigInt(9),
        messages: [gmailMessage({
          uid: BigInt(42),
          uidValidity: BigInt(9),
          gmailThreadId: "thread-order-1",
          subject: "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
          sourceFolder: "INBOX",
          labels: ["\\Inbox"],
        })],
      }),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn().mockResolvedValue({ imported: 1, inherited: 0, lastCommittedUid: BigInt(42), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn().mockResolvedValue("/runtime/configs/mailbox-1.getmailrc"),
      runGetmail: vi.fn().mockResolvedValue(undefined),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
      enqueueShopifyOrderArchives,
    };

    await syncMailbox("mailbox-1", deps);

    expect(enqueueShopifyOrderArchives).toHaveBeenCalledTimes(1);
  });

  it("marks sync failed and does not run getmail when Shopify archive queueing fails", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: "ThreadsMuse",
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const deps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn().mockResolvedValue({
        uidValidity: BigInt(9),
        messages: [gmailMessage({
          uid: BigInt(42),
          uidValidity: BigInt(9),
          gmailThreadId: "thread-order-1",
          subject: "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
          sourceFolder: "INBOX",
          labels: ["\\Inbox"],
        })],
      }),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn().mockResolvedValue({ imported: 1, inherited: 0, lastCommittedUid: BigInt(42), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn(),
      runGetmail: vi.fn(),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
      autoArchiveEnabled: vi.fn().mockReturnValue(true),
      enqueueShopifyOrderArchives: vi.fn().mockRejectedValue(new Error("shopify_order_archive_queue_failed")),
    };

    await expect(syncMailbox("mailbox-1", deps)).rejects.toThrow("shopify_order_archive_queue_failed");
    expect(deps.runGetmail).not.toHaveBeenCalled();
    expect(deps.markError).toHaveBeenCalledWith("mailbox-1", "shopify_order_archive_queue_failed", false);
  });

  it("scans Inbox from the last committed UID and persists the next cursor", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: null,
      isActive: true,
      shopifyStoreName: null,
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const scanImapLease = {
      assertOwned: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
      fencingToken: 1,
    };
    const getmailImapLease = {
      assertOwned: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
      fencingToken: 2,
    };
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn().mockResolvedValue({ status: "ACTIVE", queueId: 7 }),
      enqueueBackfill: vi.fn().mockResolvedValue(undefined),
      scanInbox: vi.fn().mockResolvedValue({
        uidValidity: BigInt(9),
        messages: [{
          uid: BigInt(42),
          uidValidity: BigInt(9),
          gmailMessageId: "gmail-42",
          gmailThreadId: "thread-1",
          rfcMessageId: "<m42@example.com>",
          internalDate: new Date("2026-01-02T00:00:00Z"),
          flags: [],
          labels: ["\\Inbox"],
        }],
      }),
      discoverLabels: vi.fn().mockResolvedValue([
        { name: "Support/Test", normalizedName: "support/test", type: "USER", mutable: true },
      ]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn()
        .mockResolvedValueOnce({ imported: 1, inherited: 0, lastCommittedUid: BigInt(41), responseMetricInputs: [], adminReplyMetricInputs: [] })
        .mockResolvedValueOnce({ imported: 0, inherited: 0, lastCommittedUid: BigInt(42), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn().mockResolvedValue("/runtime/configs/mailbox-1.getmailrc"),
      runGetmail: vi.fn().mockResolvedValue(undefined),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      acquireImapLock: vi.fn()
        .mockResolvedValueOnce(scanImapLease)
        .mockResolvedValueOnce(getmailImapLease),
      markError: vi.fn(),
    };

    const result = await syncMailbox("mailbox-1", deps);

    expect(deps.scanInbox).toHaveBeenCalledWith({
      email: "support@example.com",
      appPassword: "app-pass",
      initialSyncAfter: mailbox.initialSyncAfter,
      lastCommittedUid: BigInt(41),
    });
    expect(deps.provisionMailbox).toHaveBeenCalledWith("mailbox-1");
    expect(deps.enqueueBackfill).toHaveBeenCalledWith("mailbox-1");
    expect(deps.persistLabelCatalog).toHaveBeenCalledWith("mailbox-1", [
      { name: "Support/Test", normalizedName: "support/test", type: "USER", mutable: true },
    ]);
    expect(deps.reconcileInboxState).toHaveBeenCalledTimes(2);
    expect(deps.persist).toHaveBeenCalledTimes(2);
    expect(deps.materializeConfig).toHaveBeenCalledWith({
      mailbox,
      lastCommittedUid: BigInt(41),
    });
    expect(deps.runGetmail).toHaveBeenCalledWith("/runtime/configs/mailbox-1.getmailrc");
    expect(deps.releaseLease).toHaveBeenCalledWith("mailbox-1", expect.any(String));
    expect(deps.acquireImapLock).toHaveBeenCalledTimes(2);
    expect(deps.acquireImapLock).toHaveBeenNthCalledWith(1, "mailbox-1");
    expect(deps.acquireImapLock).toHaveBeenNthCalledWith(2, "mailbox-1");
    expect(scanImapLease.assertOwned).toHaveBeenCalled();
    expect(scanImapLease.release).toHaveBeenCalledTimes(1);
    expect(getmailImapLease.assertOwned).toHaveBeenCalled();
    expect(getmailImapLease.release).toHaveBeenCalledTimes(1);
    expect(scanImapLease.assertOwned.mock.invocationCallOrder[0]).toBeLessThan(
      (deps.persist as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    );
    expect(scanImapLease.release.mock.invocationCallOrder[0]).toBeLessThan(
      (deps.persist as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    );
    expect(getmailImapLease.assertOwned.mock.invocationCallOrder[0]).toBeLessThan(
      (deps.runGetmail as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    );
    expect(getmailImapLease.release.mock.invocationCallOrder[0]).toBeLessThan(
      (deps.persist as ReturnType<typeof vi.fn>).mock.invocationCallOrder[1],
    );
    expect(result).toEqual({ mailboxId: "mailbox-1", skipped: false, imported: 1, inherited: 0, lastCommittedUid: BigInt(42) });
  });

  it("marks the mailbox degraded with a safe error code", async () => {
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue({
        id: "mailbox-1",
        tenantId: "tenant-1",
        storeId: "store-1",
        email: "support@example.com",
        initialSyncAfter: new Date(),
        rtQueueId: 7,
        isActive: true,
        shopifyStoreName: null,
        syncCursor: null,
      }),
      getAppPassword: vi.fn().mockRejectedValue(new Error("gmail_auth_failed")),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn(),
      discoverLabels: vi.fn(),
      persistLabelCatalog: vi.fn(),
      reconcileInboxState: vi.fn(),
      persist: vi.fn(),
      recordCustomerMessage: vi.fn(),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn(),
      runGetmail: vi.fn(),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    };

    await expect(syncMailbox("mailbox-1", deps)).rejects.toThrow("gmail_auth_failed");
    expect(deps.markError).toHaveBeenCalledWith("mailbox-1", "gmail_auth_failed", true);
  });

  it("persists Inbox messages when Sent scan drops the IMAP connection", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: null,
      syncCursor: { lastCommittedUid: BigInt(1), uidValidity: BigInt(9) },
    };
    const inboxMessage = gmailMessage({ uid: BigInt(1), uidValidity: BigInt(9) });
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn().mockResolvedValue({ uidValidity: BigInt(9), messages: [inboxMessage] }),
      scanSent: vi.fn().mockRejectedValue(new Error("Connection not available")),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn().mockResolvedValue({
        imported: 1,
        inherited: 0,
        lastCommittedUid: BigInt(1),
        responseMetricInputs: [],
        adminReplyMetricInputs: [],
      }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn(),
      runGetmail: vi.fn(),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    };

    const result = await syncMailbox("mailbox-1", deps);

    expect(deps.persist).toHaveBeenCalledWith(expect.objectContaining({ messages: [inboxMessage] }));
    expect(deps.markError).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({
      mailboxId: "mailbox-1",
      skipped: false,
      imported: 1,
      inherited: 0,
      lastCommittedUid: BigInt(1),
    }));
  });

  it("moves skipped sender messages to Spam before getmail", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: null,
      syncCursor: null,
    };
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn().mockResolvedValue({ status: "ACTIVE", queueId: 7 }),
      scanInbox: vi.fn().mockResolvedValue({
        uidValidity: BigInt(55),
        messages: [
          gmailMessage({ uid: BigInt(10), gmailMessageId: "bad-1", fromEmail: "bad@example.com" }),
          gmailMessage({ uid: BigInt(11), gmailMessageId: "ok-1", fromEmail: "ok@example.com" }),
        ],
      }),
      loadSkippedSenders: vi.fn().mockResolvedValue(new Set(["bad@example.com"])),
      moveInboxMessagesToSpam: vi.fn().mockResolvedValue(undefined),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn()
        .mockResolvedValueOnce({ imported: 1, inherited: 0, lastCommittedUid: BigInt(0), responseMetricInputs: [], adminReplyMetricInputs: [] })
        .mockResolvedValueOnce({ imported: 0, inherited: 0, lastCommittedUid: BigInt(11), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn().mockResolvedValue("/runtime/configs/mailbox-1.getmailrc"),
      runGetmail: vi.fn().mockResolvedValue(undefined),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    };

    await syncMailbox("mailbox-1", deps);

    expect(deps.moveInboxMessagesToSpam).toHaveBeenCalledWith({
      email: "support@example.com",
      appPassword: "app-pass",
      uids: [10],
    });
    expect(deps.runGetmail).toHaveBeenCalledTimes(1);
    expect(deps.persist).toHaveBeenCalledWith(expect.objectContaining({
      messages: [expect.objectContaining({ gmailMessageId: "ok-1" })],
    }));
  });

  it("does not run getmail when skipped sender spam move fails", async () => {
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue({
        id: "mailbox-1",
        tenantId: "tenant-1",
        storeId: "store-1",
        email: "support@example.com",
        initialSyncAfter: new Date(),
        rtQueueId: 7,
        isActive: true,
        shopifyStoreName: null,
        syncCursor: null,
      }),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn().mockResolvedValue({ status: "ACTIVE", queueId: 7 }),
      scanInbox: vi.fn().mockResolvedValue({
        uidValidity: BigInt(55),
        messages: [gmailMessage({ uid: BigInt(10), gmailMessageId: "bad-1", fromEmail: "bad@example.com" })],
      }),
      loadSkippedSenders: vi.fn().mockResolvedValue(new Set(["bad@example.com"])),
      moveInboxMessagesToSpam: vi.fn().mockRejectedValue(new Error("gmail_spam_move_failed")),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn(),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn(),
      runGetmail: vi.fn(),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    };

    await expect(syncMailbox("mailbox-1", deps)).rejects.toThrow("gmail_spam_move_failed");
    expect(deps.runGetmail).not.toHaveBeenCalled();
  });

  it("rescans from the configured Inbox window when Gmail UIDVALIDITY changes", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: null,
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const scanInbox = vi.fn()
      .mockResolvedValueOnce({ uidValidity: BigInt(10), messages: [] })
      .mockResolvedValueOnce({ uidValidity: BigInt(10), messages: [] });
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn().mockResolvedValue({ status: "ACTIVE", queueId: 7 }),
      scanInbox,
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn().mockResolvedValue({ imported: 0, inherited: 0, lastCommittedUid: BigInt(0), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn(),
      runGetmail: vi.fn(),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    };

    await syncMailbox("mailbox-1", deps);

    expect(scanInbox).toHaveBeenCalledTimes(2);
    expect(scanInbox).toHaveBeenNthCalledWith(1, expect.objectContaining({ lastCommittedUid: BigInt(41) }));
    expect(scanInbox).toHaveBeenNthCalledWith(2, expect.objectContaining({ lastCommittedUid: BigInt(0) }));
    expect(deps.persist).toHaveBeenCalledWith(expect.objectContaining({
      uidValidity: BigInt(10),
      mailbox: expect.objectContaining({
        syncCursor: expect.objectContaining({ lastCommittedUid: BigInt(0) }),
      }),
    }));
  });

  it("skips without touching Gmail when another worker holds the DB lease", async () => {
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue({
        id: "mailbox-1",
        tenantId: "tenant-1",
        storeId: "store-1",
        email: "support@example.com",
        initialSyncAfter: new Date(),
        rtQueueId: 7,
        isActive: true,
        shopifyStoreName: null,
        syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
      }),
      getAppPassword: vi.fn(),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn(),
      discoverLabels: vi.fn(),
      persistLabelCatalog: vi.fn(),
      reconcileInboxState: vi.fn(),
      persist: vi.fn(),
      recordCustomerMessage: vi.fn(),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn(),
      runGetmail: vi.fn(),
      acquireLease: vi.fn().mockResolvedValue(false),
      releaseLease: vi.fn(),
      markError: vi.fn(),
    };

    await expect(syncMailbox("mailbox-1", deps)).resolves.toEqual({
      mailboxId: "mailbox-1",
      skipped: true,
      imported: 0,
      inherited: 0,
      lastCommittedUid: BigInt(41),
    });
    expect(deps.getAppPassword).not.toHaveBeenCalled();
    expect(deps.releaseLease).not.toHaveBeenCalled();
  });

  it("propagates IMAP contention so the worker can delay the sync job", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date(),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: null,
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const imapBusy = new Error("gmail_imap_lock_busy");
    const deps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      acquireLease: vi.fn().mockResolvedValue(true),
      acquireImapLock: vi.fn().mockRejectedValue(imapBusy),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    } as unknown as MailboxSyncDeps;

    await expect(syncMailbox("mailbox-1", deps)).rejects.toBe(imapBusy);
    expect(deps.markError).not.toHaveBeenCalled();
    expect(deps.releaseLease).toHaveBeenCalledWith("mailbox-1", expect.any(String));
  });

  it("propagates IMAP cooldown so a backfill cursor is not lost", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date(),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: null,
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const cooldown = new Error("gmail_imap_cooldown");
    const deps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      acquireLease: vi.fn().mockResolvedValue(true),
      acquireImapLock: vi.fn().mockRejectedValue(cooldown),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    } as unknown as MailboxSyncDeps;

    await expect(backfillMailbox({ mailboxId: "mailbox-1", folder: "INBOX", lastCommittedUid: "41" }, deps))
      .rejects.toBe(cooldown);
    expect(deps.markError).not.toHaveBeenCalled();
    expect(deps.releaseLease).toHaveBeenCalledWith("mailbox-1", expect.any(String));
  });

  it("records retryable delivery failures without permanently degrading the mailbox", async () => {
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue({
        id: "mailbox-1",
        tenantId: "tenant-1",
        storeId: "store-1",
        email: "support@example.com",
        initialSyncAfter: new Date(),
        rtQueueId: 7,
        isActive: true,
        shopifyStoreName: null,
        syncCursor: null,
      }),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn().mockResolvedValue({ status: "ACTIVE", queueId: 7 }),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      scanInbox: vi.fn().mockResolvedValue({
        uidValidity: BigInt(1),
        messages: [{
          uid: BigInt(1),
          uidValidity: BigInt(1),
          gmailMessageId: "gmail-1",
          gmailThreadId: "thread-1",
          rfcMessageId: "<m1@example.test>",
          internalDate: new Date(),
          flags: [],
          labels: ["\\Inbox"],
        }],
      }),
      persist: vi.fn().mockResolvedValue({ imported: 1, inherited: 0, lastCommittedUid: BigInt(0), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn().mockResolvedValue("/runtime/configs/mailbox-1.getmailrc"),
      runGetmail: vi.fn().mockRejectedValue(new Error("getmail_delivery_failed")),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    };

    await expect(syncMailbox("mailbox-1", deps)).rejects.toThrow("getmail_delivery_failed");
    expect(deps.markError).toHaveBeenCalledWith("mailbox-1", "getmail_delivery_failed", false);
    expect(deps.releaseLease).toHaveBeenCalled();
  });

  it("records chronological inbound and confirmed outbound response events", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: null,
      syncCursor: { lastCommittedUid: BigInt(41), uidValidity: BigInt(9) },
    };
    const recordCustomerMessage = vi.fn().mockResolvedValue(undefined);
    const recordAdminReply = vi.fn().mockResolvedValue(undefined);
    const deps: MailboxSyncDeps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn().mockResolvedValue({ status: "ACTIVE", queueId: 7 }),
      scanInbox: vi.fn().mockResolvedValue({
        uidValidity: BigInt(9),
        messages: [{
          uid: BigInt(42),
          uidValidity: BigInt(9),
          gmailMessageId: "gmail-42",
          gmailThreadId: "thread-1",
          rfcMessageId: "<m42@example.com>",
          internalDate: new Date("2026-01-02T10:00:00Z"),
          fromEmail: "customer@example.com",
          flags: [],
          labels: ["\\Inbox"],
        }],
      }),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      recordCustomerMessage,
      recordAdminReply,
      persist: vi.fn()
        .mockResolvedValueOnce({
          imported: 1,
          inherited: 0,
          lastCommittedUid: BigInt(41),
          responseMetricInputs: [{
            tenantId: "tenant-1",
            storeId: "store-1",
            mailboxId: "mailbox-1",
            conversationId: "conversation-1",
            customerMessageLinkId: "link-inbound-1",
            messageAt: new Date("2026-01-02T10:00:00Z"),
          }],
          adminReplyMetricInputs: [{
            conversationId: "conversation-1",
            adminReplyMessageLinkId: "link-outbound-1",
            actorUserId: null,
            repliedAt: new Date("2026-01-02T11:00:00Z"),
          }],
        })
        .mockResolvedValueOnce({ imported: 0, inherited: 0, lastCommittedUid: BigInt(42), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      materializeConfig: vi.fn().mockResolvedValue("/runtime/configs/mailbox-1.getmailrc"),
      runGetmail: vi.fn().mockResolvedValue(undefined),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
    };

    await syncMailbox("mailbox-1", deps);

    expect(recordCustomerMessage).toHaveBeenCalledWith({
      tenantId: "tenant-1",
      storeId: "store-1",
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      customerMessageLinkId: "link-inbound-1",
      messageAt: new Date("2026-01-02T10:00:00Z"),
    });
    expect(recordAdminReply).toHaveBeenCalledWith({
      conversationId: "conversation-1",
      adminReplyMessageLinkId: "link-outbound-1",
      actorUserId: null,
      repliedAt: new Date("2026-01-02T11:00:00Z"),
    });
    expect(recordCustomerMessage.mock.invocationCallOrder[0]).toBeLessThan(
      recordAdminReply.mock.invocationCallOrder[0],
    );
  });

  it("backfills Inbox Shopify orders with Inbox suppression and queues Archive while advancing the cursor", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: "ThreadsMuse",
      syncCursor: null,
    };
    const messages = Array.from({ length: 20 }, (_, index) => gmailMessage({
      uid: BigInt(index + 1),
      uidValidity: BigInt(9),
      gmailMessageId: `gmail-${index + 1}`,
      gmailThreadId: index === 0 ? "thread-order-1" : `thread-${index + 1}`,
      subject: index === 0
        ? "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen"
        : "Customer support request",
      sourceFolder: "INBOX",
      labels: ["\\Inbox"],
    }));
    const enqueueShopifyOrderArchives = vi.fn().mockResolvedValue({ requested: 1, queued: 1, missing: 0 });
    const deps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn().mockResolvedValue({ uidValidity: BigInt(9), messages }),
      discoverLabels: vi.fn().mockResolvedValue([]),
      persistLabelCatalog: vi.fn().mockResolvedValue(undefined),
      reconcileInboxState: vi.fn().mockResolvedValue(undefined),
      persist: vi.fn().mockResolvedValue({ imported: 20, inherited: 0, lastCommittedUid: BigInt(20), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      persistAttachments: vi.fn().mockResolvedValue({ available: 0, rejected: 0, failed: 0, scannedMessageIds: messages.map((message) => message.gmailMessageId) }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn(),
      runGetmail: vi.fn(),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
      autoArchiveEnabled: vi.fn().mockReturnValue(true),
      enqueueShopifyOrderArchives,
    };

    const result = await backfillMailbox({ mailboxId: "mailbox-1", folder: "INBOX", lastCommittedUid: "0" }, deps);

    const suppression = new Set(["thread-order-1"]);
    expect(deps.persist).toHaveBeenCalledWith(expect.objectContaining({ suppressInboxThreadIds: suppression }));
    expect(deps.reconcileInboxState).toHaveBeenCalledWith(expect.objectContaining({ suppressInboxThreadIds: suppression }));
    expect(enqueueShopifyOrderArchives).toHaveBeenCalledWith({
      mailboxId: "mailbox-1",
      gmailThreadIds: suppression,
      trigger: "SHOPIFY_ORDER_SUBJECT",
    });
    expect(deps.persistAttachments).toHaveBeenCalledWith({
      tenantId: "tenant-1",
      mailboxId: "mailbox-1",
      messages,
    });
    expect(result.backfillNext).toEqual({ mailboxId: "mailbox-1", folder: "INBOX", lastCommittedUid: "20" });
  });

  it("does not queue Shopify Archive operations for Sent backfill chunks", async () => {
    const mailbox = {
      id: "mailbox-1",
      tenantId: "tenant-1",
      storeId: "store-1",
      email: "support@example.com",
      initialSyncAfter: new Date("2026-01-01T00:00:00Z"),
      rtQueueId: 7,
      isActive: true,
      shopifyStoreName: "ThreadsMuse",
      syncCursor: null,
    };
    const enqueueShopifyOrderArchives = vi.fn().mockResolvedValue({ requested: 1, queued: 1, missing: 0 });
    const deps = {
      findMailbox: vi.fn().mockResolvedValue(mailbox),
      getAppPassword: vi.fn().mockResolvedValue("app-pass"),
      provisionMailbox: vi.fn(),
      scanInbox: vi.fn(),
      scanSent: vi.fn().mockResolvedValue({
        uidValidity: BigInt(9),
        messages: [gmailMessage({
          uid: BigInt(1),
          uidValidity: BigInt(9),
          gmailThreadId: "thread-order-1",
          subject: "[ThreadsMuse] Order #TM30583 placed by Amanda Christensen",
          sourceFolder: "SENT",
          labels: ["sent"],
        })],
      }),
      discoverLabels: vi.fn(),
      persistLabelCatalog: vi.fn(),
      reconcileInboxState: vi.fn(),
      persist: vi.fn().mockResolvedValue({ imported: 1, inherited: 0, lastCommittedUid: BigInt(1), responseMetricInputs: [], adminReplyMetricInputs: [] }),
      recordCustomerMessage: vi.fn().mockResolvedValue(undefined),
      recordAdminReply: vi.fn().mockResolvedValue(undefined),
      materializeConfig: vi.fn(),
      runGetmail: vi.fn(),
      acquireLease: vi.fn().mockResolvedValue(true),
      releaseLease: vi.fn().mockResolvedValue(undefined),
      markError: vi.fn(),
      autoArchiveEnabled: vi.fn().mockReturnValue(true),
      enqueueShopifyOrderArchives,
    };

    await backfillMailbox({ mailboxId: "mailbox-1", folder: "SENT", lastCommittedUid: "0" }, deps);

    expect(enqueueShopifyOrderArchives).not.toHaveBeenCalled();
    expect(deps.reconcileInboxState).not.toHaveBeenCalled();
  });

});
