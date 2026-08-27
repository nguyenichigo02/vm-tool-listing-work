import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  prismaMock,
  transactionMock,
  enqueueMock,
  gmailAdapterMock,
  getPasswordMock,
  createGmailAdapterMock,
  imapLeaseMock,
} = vi.hoisted(() => {
  const transactionMock = {
    gmailLabel: { findFirst: vi.fn().mockResolvedValue({ id: "inbox-label" }) },
    gmailLabelOperation: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "operation-1", state: "PENDING" }),
      upsert: vi.fn().mockResolvedValue({ id: "operation-1", state: "PENDING" }),
      update: vi.fn().mockResolvedValue({}),
    },
    conversationLabel: {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue({}),
    },
  };
  const gmailAdapterMock = {
    archiveThread: vi.fn(),
    threadHasInbox: vi.fn(),
  };
  return {
    prismaMock: {
      $transaction: vi.fn(async (callback: (tx: typeof transactionMock) => unknown) => callback(transactionMock)),
      gmailLabelOperation: {
        findUnique: vi.fn(),
        update: vi.fn().mockResolvedValue({}),
      },
    },
    transactionMock,
    enqueueMock: vi.fn().mockResolvedValue(undefined),
    gmailAdapterMock,
    getPasswordMock: vi.fn().mockResolvedValue("app-pass"),
    createGmailAdapterMock: vi.fn().mockReturnValue(gmailAdapterMock),
    imapLeaseMock: {
      assertOwned: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
      fencingToken: 1,
    },
  };
});

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("./queue", () => ({ enqueueGmailLabelOperation: enqueueMock }));
vi.mock("@/lib/rt/client", () => ({ setTicketGmailLabels: vi.fn() }));
vi.mock("./credentials", () => ({ getDecryptedAppPassword: getPasswordMock }));
vi.mock("./gmail-client", () => ({ createGmailAdapter: createGmailAdapterMock }));
vi.mock("./imap-lock", () => ({
  acquireMailboxImapLock: vi.fn().mockResolvedValue(imapLeaseMock),
  isMailboxImapRetryableError: vi.fn((error: unknown) => error instanceof Error && [
    "gmail_imap_lock_busy",
    "gmail_imap_cooldown",
    "gmail_imap_lock_lost",
  ].includes(error.message)),
  mailboxImapRetryAfterMs: vi.fn().mockReturnValue(5_000),
}));

import { archiveOperationIdempotencyKey, createArchiveOperation, processGmailLabelOperation } from "./labels";

beforeEach(() => {
  vi.clearAllMocks();
  enqueueMock.mockResolvedValue(undefined);
  getPasswordMock.mockResolvedValue("app-pass");
  createGmailAdapterMock.mockReturnValue(gmailAdapterMock);
  imapLeaseMock.assertOwned.mockResolvedValue(undefined);
  imapLeaseMock.release.mockResolvedValue(undefined);
});

describe("Gmail Archive operation identity", () => {
  it("uses one stable key for one conversation version", () => {
    const input = {
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      lastActivityAt: new Date("2026-08-14T08:00:00.000Z"),
    };

    expect(archiveOperationIdempotencyKey(input)).toBe(archiveOperationIdempotencyKey(input));
  });

  it("creates a new key when the conversation activity version changes", () => {
    const base = {
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
    };

    expect(archiveOperationIdempotencyKey({ ...base, lastActivityAt: null }))
      .not.toBe(archiveOperationIdempotencyKey({ ...base, lastActivityAt: new Date("2026-08-14T08:00:00.000Z") }));
  });

  it("optimistically removes Inbox and enqueues one deterministic Archive operation", async () => {
    await expect(createArchiveOperation({
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      actorUserId: "user-1",
      gmailThreadId: "thread-1",
      lastActivityAt: new Date("2026-08-14T08:00:00.000Z"),
    })).resolves.toMatchObject({ id: "operation-1", state: "PENDING" });

    expect(transactionMock.conversationLabel.deleteMany).toHaveBeenCalledWith({
      where: { conversationId: "conversation-1", labelId: "inbox-label" },
    });
    expect(transactionMock.gmailLabelOperation.upsert).toHaveBeenCalledWith({
      where: { idempotencyKey: expect.any(String) },
      create: expect.objectContaining({
        mailboxId: "mailbox-1",
        conversationId: "conversation-1",
        type: "ARCHIVE",
        desiredPayload: {
          gmailThreadId: "thread-1",
          archiveVersion: "2026-08-14T08:00:00.000Z",
          trigger: "MANUAL",
        },
      }),
      update: {},
    });
    expect(enqueueMock).toHaveBeenCalledWith("operation-1");
  });

  it("records system Shopify subject provenance for an automatic Archive", async () => {
    await createArchiveOperation({
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      actorUserId: null,
      gmailThreadId: "thread-1",
      lastActivityAt: new Date("2026-08-18T08:00:00.000Z"),
      trigger: "SHOPIFY_ORDER_SUBJECT",
    });

    expect(transactionMock.gmailLabelOperation.upsert).toHaveBeenCalledWith({
      where: { idempotencyKey: expect.any(String) },
      create: expect.objectContaining({
        actorUserId: null,
        desiredPayload: {
          gmailThreadId: "thread-1",
          archiveVersion: "2026-08-18T08:00:00.000Z",
          trigger: "SHOPIFY_ORDER_SUBJECT",
        },
      }),
      update: {},
    });
  });

  it("restores Inbox when the operation cannot be enqueued", async () => {
    enqueueMock.mockRejectedValueOnce(new Error("redis_unavailable"));

    await expect(createArchiveOperation({
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      actorUserId: "user-1",
      gmailThreadId: "thread-1",
      lastActivityAt: null,
    })).rejects.toThrow("gmail_archive_enqueue_failed");

    expect(transactionMock.conversationLabel.upsert).toHaveBeenCalledWith({
      where: { conversationId_labelId: { conversationId: "conversation-1", labelId: "inbox-label" } },
      create: { conversationId: "conversation-1", labelId: "inbox-label" },
      update: {},
    });
    expect(transactionMock.gmailLabelOperation.update).toHaveBeenCalledWith({
      where: { id: "operation-1" },
      data: expect.objectContaining({ state: "FAILED", errorCode: "gmail_archive_enqueue_failed" }),
    });
  });

  it("keeps an archive dead-lettered when Gmail readback is unknown", async () => {
    const operation = {
      id: "operation-archive",
      mailboxId: "mailbox-1",
      actorUserId: "user-1",
      conversationId: "conversation-1",
      labelId: null,
      type: "ARCHIVE",
      desiredPayload: { gmailThreadId: "thread-1", archiveVersion: "none" },
      state: "PENDING",
      attemptCount: 4,
      mailbox: { id: "mailbox-1", email: "support@example.com", isActive: true },
      label: null,
      conversation: { gmailThreadId: "thread-1", messages: [], labels: [], rtTicketId: null },
    };
    prismaMock.gmailLabelOperation.findUnique.mockResolvedValue(operation);
    gmailAdapterMock.archiveThread.mockRejectedValueOnce(new Error("imap_timeout"));
    gmailAdapterMock.threadHasInbox.mockRejectedValueOnce(new Error("imap_timeout"));
    transactionMock.conversationLabel.upsert.mockClear();
    transactionMock.gmailLabelOperation.update.mockClear();

    await expect(processGmailLabelOperation("operation-archive")).rejects.toThrow("imap_timeout");

    expect(transactionMock.conversationLabel.upsert).not.toHaveBeenCalled();
    expect(transactionMock.gmailLabelOperation.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: "DEAD_LETTER", errorCode: "imap_timeout" }),
    }));
    expect(imapLeaseMock.release).toHaveBeenCalled();
  });

  it("completes Archive in the worker without sending an RT label update", async () => {
    const operation = {
      id: "operation-archive",
      mailboxId: "mailbox-1",
      actorUserId: "user-1",
      conversationId: "conversation-1",
      labelId: null,
      type: "ARCHIVE",
      desiredPayload: { gmailThreadId: "thread-1", archiveVersion: "none" },
      state: "PENDING",
      attemptCount: 0,
      mailbox: { id: "mailbox-1", email: "support@example.com", isActive: true },
      label: null,
      conversation: { gmailThreadId: "thread-1", messages: [], labels: [], rtTicketId: null },
    };
    prismaMock.gmailLabelOperation.findUnique.mockResolvedValue(operation);
    transactionMock.gmailLabelOperation.findUnique.mockResolvedValue(operation);
    gmailAdapterMock.archiveThread.mockResolvedValueOnce({ outcome: "ARCHIVED", matched: 1, mutationApplied: true });
    transactionMock.conversationLabel.deleteMany.mockClear();

    await expect(processGmailLabelOperation("operation-archive")).resolves.toMatchObject({ id: "operation-archive" });

    expect(gmailAdapterMock.archiveThread).toHaveBeenCalledWith("thread-1");
    expect(transactionMock.conversationLabel.deleteMany).toHaveBeenCalled();
  });

  it("marks an archive succeeded when readback confirms Inbox is already absent", async () => {
    const operation = {
      id: "operation-archive",
      mailboxId: "mailbox-1",
      actorUserId: "user-1",
      conversationId: "conversation-1",
      labelId: null,
      type: "ARCHIVE",
      desiredPayload: { gmailThreadId: "thread-1", archiveVersion: "none" },
      state: "PENDING",
      attemptCount: 4,
      mailbox: { id: "mailbox-1", email: "support@example.com", isActive: true },
      label: null,
      conversation: { gmailThreadId: "thread-1", messages: [], labels: [], rtTicketId: null },
    };
    prismaMock.gmailLabelOperation.findUnique
      .mockResolvedValueOnce(operation)
      .mockResolvedValueOnce({ ...operation, state: "SUCCEEDED" });
    gmailAdapterMock.archiveThread.mockRejectedValueOnce(new Error("imap_timeout"));
    gmailAdapterMock.threadHasInbox.mockResolvedValueOnce(false);
    transactionMock.conversationLabel.upsert.mockClear();
    transactionMock.gmailLabelOperation.update.mockClear();

    await expect(processGmailLabelOperation("operation-archive")).resolves.toMatchObject({ state: "SUCCEEDED" });

    expect(transactionMock.conversationLabel.upsert).not.toHaveBeenCalled();
    expect(transactionMock.gmailLabelOperation.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: "SUCCEEDED", errorCode: null }),
    }));
  });

  it("dead-letters protected Gmail labels without spending queue retries", async () => {
    const operation = {
      id: "operation-protected-label",
      mailboxId: "mailbox-1",
      actorUserId: "user-1",
      conversationId: "conversation-1",
      labelId: "label-1",
      type: "ASSIGN",
      desiredPayload: {},
      state: "PENDING",
      attemptCount: 0,
      mailbox: { id: "mailbox-1", email: "support@example.com", isActive: true },
      label: { name: "\\Inbox" },
      conversation: { gmailThreadId: "thread-1", messages: [], labels: [], rtTicketId: null },
    };
    prismaMock.gmailLabelOperation.findUnique.mockResolvedValue(operation);
    transactionMock.gmailLabelOperation.update.mockClear();

    await expect(processGmailLabelOperation(operation.id)).rejects.toThrow(
      "gmail_system_label_read_only",
    );
    expect(transactionMock.gmailLabelOperation.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: "DEAD_LETTER", errorCode: "gmail_system_label_read_only" }),
    }));
  });
});
