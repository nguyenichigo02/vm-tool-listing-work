import { describe, expect, it, vi } from "vitest";
import { repairGmailThread } from "./gmail-thread-repair";

describe("repairGmailThread", () => {
  it("persists bodies and attachments after the coordinated Gmail fetch completes", async () => {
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
        findMailbox: vi.fn().mockResolvedValue({
          id: "mailbox-1",
          email: "business@example.com",
          tenantId: "tenant-1",
        }),
        getAppPassword: vi.fn().mockResolvedValue("app-password"),
        fetchThreadMessages: vi.fn().mockResolvedValue({ messages: [message] }),
        persistBodies,
        persistAttachments,
      },
    );

    expect(result).toEqual({ status: "REPAIRED", messageCount: 1 });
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
  });

  it("skips a repair when the mailbox no longer exists", async () => {
    const fetchThreadMessages = vi.fn();

    const result = await repairGmailThread(
      {
        mailboxId: "mailbox-1",
        conversationId: "conversation-1",
        gmailThreadId: "thread-1",
      },
      {
        findMailbox: vi.fn().mockResolvedValue(null),
        fetchThreadMessages,
      },
    );

    expect(result).toEqual({ status: "SKIPPED", reason: "mailbox_not_found", messageCount: 0 });
    expect(fetchThreadMessages).not.toHaveBeenCalled();
  });
});
