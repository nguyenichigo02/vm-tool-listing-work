import { describe, expect, it } from "vitest";
import { deriveMailboxReplyStatus, GMAIL_CONFIRMATION_WARNING } from "./reply-status";

describe("mailbox reply delivery status", () => {
  it("marks SMTP-accepted replies as SENT while confirmation is pending", () => {
    expect(
      deriveMailboxReplyStatus({
        sendJobState: "completed",
        sendResult: { status: "ACCEPTED" },
        confirmationJob: { state: "active" },
      }),
    ).toEqual({
      status: "SENT",
      confirmationStatus: "PENDING",
    });
  });

  it("keeps SMTP rejection retryable as FAILED", () => {
    expect(
      deriveMailboxReplyStatus({
        sendJobState: "failed",
      }),
    ).toEqual({
      status: "FAILED",
    });
  });

  it("keeps an accepted reply SENT when IMAP confirmation is unknown", () => {
    expect(
      deriveMailboxReplyStatus({
        sendJobState: "completed",
        sendResult: { status: "ACCEPTED" },
        confirmationJob: {
          state: "completed",
          result: { status: "UNKNOWN" },
        },
      }),
    ).toEqual({
      status: "SENT",
      confirmationStatus: "UNKNOWN",
      confirmationErrorMessage: GMAIL_CONFIRMATION_WARNING,
    });
  });

  it("confirms an accepted reply only after IMAP readback succeeds", () => {
    expect(
      deriveMailboxReplyStatus({
        sendJobState: "completed",
        sendResult: { status: "ACCEPTED" },
        confirmationJob: {
          state: "completed",
          result: { status: "SENT" },
        },
      }),
    ).toEqual({
      status: "SENT",
      confirmationStatus: "CONFIRMED",
    });
  });
});
