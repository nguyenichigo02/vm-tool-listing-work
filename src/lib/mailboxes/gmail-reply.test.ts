import type nodemailer from "nodemailer";
import { describe, expect, it, vi } from "vitest";
import { confirmGmailMessage, sendGmailMessage } from "./gmail-reply";

describe("new Gmail message", () => {
  it("sends a standalone message without reply headers", async () => {
    const sendMail = vi.fn().mockResolvedValue({ accepted: ["customer@example.com"] });
    const close = vi.fn();
    const createTransport = vi.fn().mockReturnValue({ sendMail, close });

    await sendGmailMessage({
      credentials: { email: "support@example.com", appPassword: "secret" },
      fromName: "Support",
      to: ["customer@example.com"],
      cc: ["copy@example.com"],
      bcc: ["private@example.com"],
      subject: "Order details",
      text: "Hello customer",
      html: "<p>Hello customer</p>",
      createTransport: createTransport as unknown as typeof nodemailer.createTransport,
      generateMessageId: () => "<compose-test@example.com>",
    });

    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ["customer@example.com"],
        cc: ["copy@example.com"],
        bcc: ["private@example.com"],
        subject: "Order details",
        messageId: "<compose-test@example.com>",
      }),
    );
    const message = sendMail.mock.calls[0][0];
    expect(message).not.toHaveProperty("inReplyTo");
    expect(message).not.toHaveProperty("references");
    expect(close).toHaveBeenCalledOnce();
  });

  it("confirms the standalone message in Gmail Sent", async () => {
    const internalDate = new Date("2026-09-06T08:00:00.000Z");
    await expect(
      confirmGmailMessage({
        rfcMessageId: "<compose-test@example.com>",
        waitForMessageById: vi.fn().mockResolvedValue({
          gmailMessageId: "gmail-message-1",
          gmailThreadId: "gmail-thread-1",
          uid: BigInt(22),
          uidValidity: BigInt(7),
          internalDate,
          labels: ["\\Sent"],
        }),
      }),
    ).resolves.toEqual({
      rfcMessageId: "<compose-test@example.com>",
      gmailMessageId: "gmail-message-1",
      gmailThreadId: "gmail-thread-1",
      uid: BigInt(22),
      uidValidity: BigInt(7),
      internalDate,
    });
  });
});
