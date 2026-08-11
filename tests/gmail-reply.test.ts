import { describe, expect, it, vi } from "vitest";
import { confirmGmailThreadReply, sendGmailThreadReply } from "../src/lib/mailboxes/gmail-reply";

const sentMetadata = {
  uid: BigInt(101),
  uidValidity: BigInt(202),
  gmailMessageId: "gmail-message-1",
  gmailThreadId: "thread-1",
  rfcMessageId: "<mockupai-reply-fixed@example.test>",
  internalDate: new Date("2026-06-25T00:00:00Z"),
  flags: [],
  labels: ["\\Sent"],
};

describe("Gmail thread reply sender", () => {
  it("sends through Gmail SMTP with thread-preserving headers and returns safe metadata", async () => {
    const sendMail = vi.fn().mockResolvedValue({ accepted: ["customer@example.test"] });
    const close = vi.fn();
    const createTransport = vi.fn().mockReturnValue({ sendMail, close });

    const result = await sendGmailThreadReply({
      credentials: { email: "support@example.test", appPassword: "never-return-me" },
      to: "customer@example.test",
      fromName: "Support Team",
      subject: "Original customer subject",
      text: "Agent reply body",
      html: "<p><strong>Agent reply body</strong></p>",
      gmailThreadId: "thread-1",
      latestExternalMessageId: "<customer-last@example.test>",
      references: ["<customer-first@example.test>"],
      createTransport,
      generateMessageId: () => "<mockupai-reply-fixed@example.test>",
    });

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: { name: "Support Team", address: "support@example.test" },
      to: "customer@example.test",
      subject: "Re: Original customer subject",
      text: "Agent reply body",
      html: "<p><strong>Agent reply body</strong></p>",
      messageId: "<mockupai-reply-fixed@example.test>",
      inReplyTo: "<customer-last@example.test>",
      references: "<customer-first@example.test> <customer-last@example.test>",
      attachments: undefined,
    }));
    expect(result).toEqual({
      rfcMessageId: "<mockupai-reply-fixed@example.test>",
    });
    expect("appPassword" in result).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps legacy plain-text replies free of an HTML body", async () => {
    const sendMail = vi.fn().mockResolvedValue({ accepted: ["customer@example.test"] });
    const createTransport = vi.fn().mockReturnValue({ sendMail, close: vi.fn() });

    await sendGmailThreadReply({
      credentials: { email: "support@example.test", appPassword: "secret" },
      to: "customer@example.test",
      subject: "Subject",
      text: "Body",
      gmailThreadId: "thread-1",
      latestExternalMessageId: "<customer@example.test>",
      references: [],
      createTransport,
      generateMessageId: () => "<mockupai-reply-fixed@example.test>",
    });

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ text: "Body" }));
    expect(sendMail.mock.calls[0][0]).not.toHaveProperty("html");
  });

  it("rejects Gmail read-back that is not in Sent or not in the expected thread", async () => {
    const waitForMessageById = vi.fn().mockResolvedValue({ ...sentMetadata, labels: [] });

    await expect(confirmGmailThreadReply({
      rfcMessageId: sentMetadata.rfcMessageId,
      gmailThreadId: "thread-1",
      waitForMessageById,
      readbackAttempts: 1,
      readbackDelayMs: 0,
    })).rejects.toThrow("gmail_reply_not_in_sent");

    await expect(confirmGmailThreadReply({
      rfcMessageId: sentMetadata.rfcMessageId,
      gmailThreadId: "thread-1",
      waitForMessageById: vi.fn().mockResolvedValue({ ...sentMetadata, gmailThreadId: "other-thread" }),
      readbackAttempts: 1,
      readbackDelayMs: 0,
    })).rejects.toThrow("gmail_reply_thread_mismatch");
  });

  it("polls boundedly until Gmail Sent exposes the generated Message-ID", async () => {
    const waitForMessageById = vi.fn().mockResolvedValue(sentMetadata);

    await expect(confirmGmailThreadReply({
      rfcMessageId: "<mockupai-reply-fixed@example.test>",
      gmailThreadId: "thread-1",
      waitForMessageById,
      readbackAttempts: 3,
      readbackDelayMs: 0,
    })).resolves.toMatchObject({ gmailThreadId: "thread-1" });

    expect(waitForMessageById).toHaveBeenCalledWith(
      "<mockupai-reply-fixed@example.test>",
      { attempts: 3, delayMs: 0 },
    );
  });

  it("passes uploaded attachments through to Gmail SMTP", async () => {
    const sendMail = vi.fn().mockResolvedValue({ accepted: ["customer@example.test"] });
    const createTransport = vi.fn().mockReturnValue({ sendMail, close: vi.fn() });

    await sendGmailThreadReply({
      credentials: { email: "support@example.test", appPassword: "secret" },
      to: "customer@example.test",
      subject: "Subject",
      text: "Body",
      gmailThreadId: "thread-1",
      latestExternalMessageId: "<customer@example.test>",
      references: [],
      attachments: [{
        filename: "invoice.pdf",
        contentType: "application/pdf",
        content: Buffer.from("pdf"),
      }],
      createTransport,
      generateMessageId: () => "<mockupai-reply-fixed@example.test>",
    });

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      attachments: [{
        filename: "invoice.pdf",
        contentType: "application/pdf",
        content: Buffer.from("pdf"),
      }],
    }));
  });
});
