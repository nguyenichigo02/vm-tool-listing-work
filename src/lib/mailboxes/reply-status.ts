export type MailboxReplyDeliveryStatus = "QUEUED" | "SENDING" | "SENT" | "FAILED" | "UNKNOWN";
export type MailboxReplyConfirmationStatus = "PENDING" | "CONFIRMED" | "UNKNOWN";

export type MailboxReplyQueueState =
  | "waiting"
  | "active"
  | "completed"
  | "failed"
  | "delayed"
  | "paused"
  | "unknown";

export const GMAIL_CONFIRMATION_WARNING =
  "Gmail accepted the email but verification failed. Check Sent.";

interface ReplyStatusResult {
  status: MailboxReplyDeliveryStatus;
  confirmationStatus?: MailboxReplyConfirmationStatus;
  confirmationErrorMessage?: string;
}

export function deriveMailboxReplyStatus(input: {
  sendJobState: MailboxReplyQueueState;
  sendResult?: { status?: "ACCEPTED" | "SENT" | "UNKNOWN"; errorMessage?: string };
  confirmationJob?: {
    state: MailboxReplyQueueState;
    result?: { status?: "SENT" | "UNKNOWN"; errorMessage?: string };
  };
}): ReplyStatusResult {
  if (input.sendResult?.status === "ACCEPTED") {
    const confirmation = input.confirmationJob;
    if (!confirmation) {
      return {
        status: "SENT",
        confirmationStatus: "UNKNOWN",
        confirmationErrorMessage: GMAIL_CONFIRMATION_WARNING,
      };
    }
    if (confirmation.result?.status === "UNKNOWN" || confirmation.state === "failed") {
      return {
        status: "SENT",
        confirmationStatus: "UNKNOWN",
        confirmationErrorMessage: GMAIL_CONFIRMATION_WARNING,
      };
    }
    if (confirmation.state === "completed" && confirmation.result?.status === "SENT") {
      return {
        status: "SENT",
        confirmationStatus: "CONFIRMED",
      };
    }
    return {
      status: "SENT",
      confirmationStatus: "PENDING",
    };
  }

  if (input.sendResult?.status === "UNKNOWN") {
    return { status: "UNKNOWN" };
  }
  if (input.sendJobState === "failed") {
    return { status: "FAILED" };
  }
  if (input.sendJobState === "completed" && input.sendResult?.status === "SENT") {
    return {
      status: "SENT",
      confirmationStatus: "CONFIRMED",
    };
  }
  if (input.sendJobState === "active") {
    return { status: "SENDING" };
  }
  return { status: "QUEUED" };
}
