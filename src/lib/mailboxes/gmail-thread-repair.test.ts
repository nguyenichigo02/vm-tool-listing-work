import { describe, expect, it, vi } from "vitest";
import { repairGmailThread } from "./gmail-thread-repair";

describe("repairGmailThread", () => {
  it("repairs cached Gmail bodies under the shared mailbox IMAP lease", async () => {
    const lease = {
      fencingToken: 7,
      assertOwned: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
    };
    const closeActiveConnection = vi.fn().mockResolvedValue(undefined);
    let lockOptions: { onLost?: () => void } | undefined;
    const message = {
      uid: BigInt(11),
      uidValidity: BigInt(12),
      gmailMessageId: "message-1",
      gmailThreadId: "thread-1",
      rfcMessageId: "rfc-1",
      internalDate: new Date("2026-08-19T00:00:00.000Z"),
      flags: [],
      labels: [],
      body: "<p>Repaired</p>",
      contentType: "text/html",
    };
    const persistBodies = vi.fn().mockResolvedValue(undefined);
    const persistAttachments = vi.fn().mockResolvedValue({
      available: 1,
      rejected: 0,
      failed: 0,
      scannedMessageIds: ["message-1"],
    });

    const result = await repairGmailThread(
      {
        mailboxId: "mailbox-1",
        conversationId: "conversation-1",
        gmailThreadId: "thread-1",
      },
      {
        findMailbox: vi
          .fn()
          .mockResolvedValue({
            id: "mailbox-1",
            email: "business@example.com",
            tenantId: "tenant-1",
          }),
        getAppPassword: vi.fn().mockResolvedValue("app-password"),
        acquireLock: vi.fn(async (_mailboxId, options) => {
          lockOptions = options;
          return lease;
        }) as never,
        fetchThreadMessages: vi.fn(async (_input, options) => {
          options?.onAdapterReady?.({ closeActiveConnection });
          lockOptions?.onLost?.();
          return { messages: [message] };
        }) as never,
        persistBodies,
        persistAttachments,
      },
    );

    expect(result).toEqual({ status: "REPAIRED", messageCount: 1 });
    expect(closeActiveConnection).toHaveBeenCalledOnce();
    expect(lease.assertOwned).toHaveBeenCalledTimes(3);
    expect(persistBodies).toHaveBeenCalledWith(
      expect.objectContaining({
        mailboxId: "mailbox-1",
        conversationId: "conversation-1",
        gmailThreadId: "thread-1",
        messages: [message],
      }),
    );
    expect(persistAttachments).toHaveBeenCalledWith({
      tenantId: "tenant-1",
      mailboxId: "mailbox-1",
      messages: [message],
    });
    expect(lease.release).toHaveBeenCalledOnce();
  });

  it("skips a repair when the mailbox no longer exists", async () => {
    const acquireLock = vi.fn();

    const result = await repairGmailThread(
      {
        mailboxId: "mailbox-1",
        conversationId: "conversation-1",
        gmailThreadId: "thread-1",
      },
      {
        findMailbox: vi.fn().mockResolvedValue(null),
        acquireLock: acquireLock as never,
      },
    );

    expect(result).toEqual({ status: "SKIPPED", reason: "mailbox_not_found", messageCount: 0 });
    expect(acquireLock).not.toHaveBeenCalled();
  });
});
