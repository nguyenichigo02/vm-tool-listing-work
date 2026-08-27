import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  prismaMock,
  acquireLockMock,
  confirmMock,
  createGmailAdapterMock,
  gmailAdapterMock,
  imapLeaseMock,
  prepareReplyContentMock,
  recordCooldownMock,
  metricsMock,
  logAuditMock,
  commentMock,
  transactionMock,
} = vi.hoisted(() => {
  const gmailAdapterMock = {
    waitForMessageById: vi.fn(),
    closeActiveConnection: vi.fn().mockResolvedValue(undefined),
  };
  const imapLeaseMock = {
    fencingToken: 1,
    assertOwned: vi.fn().mockResolvedValue(undefined),
    release: vi.fn().mockResolvedValue(undefined),
  };
  const transactionMock = {
    mailboxConversation: {
      update: vi.fn().mockResolvedValue(undefined),
    },
    mailboxComposerAttachment: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    gmailMessageLink: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "link-1" }),
    },
  };
  return {
    prismaMock: {
      mailbox: { findFirst: vi.fn() },
      mailboxConversation: {
        findFirst: vi.fn(),
        update: vi.fn().mockResolvedValue(undefined),
      },
      mailboxComposerAttachment: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      gmailMessageLink: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "link-1" }),
      },
      $transaction: vi.fn(async (action: (tx: typeof transactionMock) => Promise<unknown>) =>
        action(transactionMock)),
    },
    acquireLockMock: vi.fn().mockResolvedValue(imapLeaseMock),
    confirmMock: vi.fn(),
    createGmailAdapterMock: vi.fn().mockReturnValue(gmailAdapterMock),
    gmailAdapterMock,
    imapLeaseMock,
    prepareReplyContentMock: vi.fn().mockReturnValue({
      text: "Reply body",
      html: null,
      contentType: "text/plain",
    }),
    recordCooldownMock: vi.fn().mockResolvedValue(60_000),
    metricsMock: { recordAdminReply: vi.fn().mockResolvedValue(undefined) },
    logAuditMock: vi.fn().mockResolvedValue(undefined),
    commentMock: vi.fn().mockResolvedValue(undefined),
    transactionMock,
  };
});

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/audit", () => ({ logAudit: logAuditMock }));
vi.mock("@/lib/mailboxes/credentials", () => ({
  getDecryptedAppPassword: vi.fn().mockResolvedValue("app-pass"),
}));
vi.mock("@/lib/mailboxes/gmail-client", () => ({ createGmailAdapter: createGmailAdapterMock }));
vi.mock("@/lib/mailboxes/gmail-reply", () => ({ confirmGmailThreadReply: confirmMock }));
vi.mock("@/lib/mailboxes/reply-content", () => ({ prepareReplyContent: prepareReplyContentMock }));
vi.mock("@/lib/mailboxes/response-metrics", () => ({ mailboxResponseMetrics: metricsMock }));
vi.mock("@/lib/mailboxes/queue", () => ({ enqueueMailboxReplyConfirmation: vi.fn() }));
vi.mock("@/lib/mailboxes/imap-lock", () => ({ acquireMailboxImapLock: acquireLockMock }));
vi.mock("../src/lib/mailboxes/gmail-cooldown", () => ({
  markGmailImapCooldown: vi.fn((error: unknown, delayMs: number) => {
    if (error && typeof error === "object") {
      Object.assign(error, { gmailImapCooldownDelayMs: delayMs });
    }
  }),
  recordedGmailImapCooldown: vi.fn().mockReturnValue(undefined),
  recordGmailImapCooldown: recordCooldownMock,
}));
vi.mock("@/lib/rt/client", () => ({ comment: commentMock, getTicketTransactions: vi.fn() }));
vi.mock("@/lib/storage/local-disk", () => ({ getStorage: vi.fn() }));

import { processMailboxReplyConfirmationJob } from "../src/lib/mailboxes/reply-job";

const input = {
  sendJobId: "reply-send-1",
  tenantId: "tenant-1",
  actorUserId: "user-1",
  storeId: "store-1",
  mailboxId: "mailbox-1",
  conversationId: "conversation-1",
  gmailThreadId: "thread-1",
  rfcMessageId: "<reply@example.com>",
  text: "Reply body",
  contentType: "text/plain",
  attachmentIds: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.mailbox.findFirst.mockResolvedValue({
    id: "mailbox-1",
    tenantId: "tenant-1",
    storeId: "store-1",
    email: "business@example.com",
    rtQueueId: 1,
    isActive: true,
  });
  prismaMock.mailboxConversation.findFirst.mockResolvedValue({
    id: "conversation-1",
    mailboxId: "mailbox-1",
    gmailThreadId: "thread-1",
    rtTicketId: null,
  });
  confirmMock.mockResolvedValue({
    rfcMessageId: "<reply@example.com>",
    gmailMessageId: "gmail-message-1",
    gmailThreadId: "thread-1",
    uid: BigInt(10),
    uidValidity: BigInt(20),
    internalDate: new Date("2026-08-27T03:00:00.000Z"),
  });
  acquireLockMock.mockResolvedValue(imapLeaseMock);
  imapLeaseMock.assertOwned.mockResolvedValue(undefined);
  imapLeaseMock.release.mockResolvedValue(undefined);
  transactionMock.gmailMessageLink.findUnique.mockResolvedValue(null);
  transactionMock.gmailMessageLink.create.mockResolvedValue({ id: "link-1" });
  transactionMock.mailboxConversation.update.mockResolvedValue(undefined);
  transactionMock.mailboxComposerAttachment.updateMany.mockResolvedValue({ count: 0 });
  commentMock.mockResolvedValue(undefined);
});

describe("mailbox reply confirmation", () => {
  it("holds the shared mailbox IMAP lease while confirming and persisting the reply", async () => {
    await expect(processMailboxReplyConfirmationJob(input)).resolves.toMatchObject({
      status: "SENT",
      confirmationStatus: "CONFIRMED",
    });

    expect(acquireLockMock).toHaveBeenCalledWith("mailbox-1", expect.objectContaining({
      onLost: expect.any(Function),
    }));
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      rfcMessageId: "<reply@example.com>",
      gmailThreadId: "thread-1",
      waitForMessageById: gmailAdapterMock.waitForMessageById,
    }));
    expect(imapLeaseMock.release).toHaveBeenCalledTimes(1);
  });

  it("records Gmail account limits and lets the worker delay the confirmation", async () => {
    const rateLimit = Object.assign(new Error("Unexpected close"), {
      code: "ClosedAfterConnectTLS",
      reason: "Account exceeded command or bandwidth limits.",
    });
    confirmMock.mockRejectedValueOnce(rateLimit);

    await expect(processMailboxReplyConfirmationJob(input)).rejects.toBe(rateLimit);
    expect(recordCooldownMock).toHaveBeenCalledWith("mailbox-1");
    expect(imapLeaseMock.release).toHaveBeenCalledTimes(1);
  });

  it("rejects an uncertain Sent readback so BullMQ retries the confirmation", async () => {
    const uncertainReadback = new Error("gmail_reply_not_found");
    confirmMock.mockRejectedValueOnce(uncertainReadback);

    await expect(processMailboxReplyConfirmationJob(input)).rejects.toBe(uncertainReadback);
    expect(imapLeaseMock.release).toHaveBeenCalledTimes(1);
  });

  it("releases the IMAP lease before persisting the confirmed reply", async () => {
    await expect(processMailboxReplyConfirmationJob(input)).resolves.toMatchObject({
      status: "SENT",
      confirmationStatus: "CONFIRMED",
    });

    expect(imapLeaseMock.release.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.$transaction.mock.invocationCallOrder[0],
    );
  });

  it("keeps the Gmail confirmation successful when the RT mirror is unavailable", async () => {
    prismaMock.mailboxConversation.findFirst.mockResolvedValueOnce({
      id: "conversation-1",
      mailboxId: "mailbox-1",
      gmailThreadId: "thread-1",
      rtTicketId: 42,
    });
    commentMock.mockRejectedValueOnce(new Error("rt_unavailable"));

    await expect(processMailboxReplyConfirmationJob(input)).resolves.toMatchObject({
      status: "SENT",
      confirmationStatus: "CONFIRMED",
    });
    expect(transactionMock.mailboxConversation.update).toHaveBeenCalledTimes(1);
  });

  it("rejects a core persistence failure so the confirmed reply can resume safely", async () => {
    const persistenceFailure = new Error("database_unavailable");
    prismaMock.$transaction.mockRejectedValueOnce(persistenceFailure);

    await expect(processMailboxReplyConfirmationJob(input)).rejects.toBe(persistenceFailure);
    expect(imapLeaseMock.release).toHaveBeenCalledTimes(1);
  });
});
