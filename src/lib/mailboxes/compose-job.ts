import { logAudit } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { getDecryptedAppPassword } from "@/lib/mailboxes/credentials";
import { createGmailAdapter } from "@/lib/mailboxes/gmail-client";
import { runGmailImapOperation } from "@/lib/mailboxes/gmail-imap-operation";
import { confirmGmailMessage, sendGmailMessage } from "@/lib/mailboxes/gmail-reply";
import {
  enqueueMailboxComposeConfirmation,
  enqueueMailboxSync,
  type MailboxComposeConfirmationJobPayload,
  type MailboxComposeJobPayload,
  type MailboxReplyJobResult,
} from "@/lib/mailboxes/queue";
import { prepareReplyContent } from "@/lib/mailboxes/reply-content";
import { getStorage } from "@/lib/storage/local-disk";

export type MailboxComposeProgress =
  | "VALIDATING"
  | "CONNECTING"
  | "SENDING"
  | "CONFIRMING"
  | "SENT"
  | "UNKNOWN";

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function transportErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}

export async function processMailboxComposeJob(
  input: MailboxComposeJobPayload,
  onProgress?: (progress: MailboxComposeProgress) => Promise<void> | void,
): Promise<MailboxReplyJobResult> {
  await onProgress?.("VALIDATING");
  const mailbox = await prisma.mailbox.findFirst({
    where: {
      id: input.mailboxId,
      tenantId: input.tenantId,
      storeId: input.storeId,
      isActive: true,
    },
  });
  if (!mailbox?.rtQueueId) throw new Error("mailbox_not_provisioned");

  const prepared = prepareReplyContent({ text: input.text, html: input.html });
  const storage = getStorage();
  try {
    const attachments = await Promise.all(
      input.attachments.map(async (attachment) => ({
        filename: attachment.filename,
        contentType: attachment.contentType,
        content: await storage.getBuffer(attachment.storagePath),
      })),
    );
    const credentials = {
      email: mailbox.email,
      appPassword: await getDecryptedAppPassword(mailbox.id),
    };
    await onProgress?.("CONNECTING");
    await onProgress?.("SENDING");
    let sent: Awaited<ReturnType<typeof sendGmailMessage>>;
    try {
      sent = await sendGmailMessage({
        credentials,
        fromName: mailbox.name || mailbox.email,
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject,
        text: prepared.text,
        html: prepared.html ?? undefined,
        attachments: attachments.length ? attachments : undefined,
      });
    } catch (error) {
      const transportCode = transportErrorCode(error);
      if (["ETIMEDOUT", "ESOCKET", "ECONNECTION", "ECONNRESET", "EPIPE"].includes(transportCode)) {
        await onProgress?.("UNKNOWN");
        return {
          status: "UNKNOWN",
          errorCode: errorCode(error) || transportCode || "gmail_compose_transport_uncertain",
          errorMessage: "Gmail delivery is uncertain. Check Sent before retrying.",
        };
      }
      throw error;
    }

    try {
      await logAudit({
        actorUserId: input.actorUserId,
        tenantId: input.tenantId,
        action: "mailbox.compose",
        resourceType: "mailbox",
        resourceId: mailbox.id,
        metadata: {
          storeId: input.storeId,
          recipientCount: input.to.length + input.cc.length + input.bcc.length,
          attachmentCount: input.attachments.length,
          rfcMessageId: sent.rfcMessageId,
        },
      });
    } catch (error) {
      console.warn("[MailboxCompose] audit_persistence_failed", {
        mailboxId: mailbox.id,
        error: errorCode(error),
      });
    }

    try {
      const confirmationJob = await enqueueMailboxComposeConfirmation({
        sendJobId: `compose-${mailbox.id}-${input.idempotencyKey}`,
        tenantId: input.tenantId,
        actorUserId: input.actorUserId,
        storeId: input.storeId,
        mailboxId: mailbox.id,
        rfcMessageId: sent.rfcMessageId,
      });
      return {
        status: "ACCEPTED",
        confirmationStatus: confirmationJob.id ? "PENDING" : "UNKNOWN",
        rfcMessageId: sent.rfcMessageId,
        ...(confirmationJob.id ? { confirmationJobId: String(confirmationJob.id) } : {}),
      };
    } catch (error) {
      return {
        status: "ACCEPTED",
        confirmationStatus: "UNKNOWN",
        errorCode: "compose_confirmation_enqueue_failed",
        errorMessage: errorCode(error),
        rfcMessageId: sent.rfcMessageId,
      };
    }
  } finally {
    await Promise.allSettled(
      input.attachments.map((attachment) => storage.delete(attachment.storagePath)),
    );
  }
}

export async function processMailboxComposeConfirmationJob(
  input: MailboxComposeConfirmationJobPayload,
  onProgress?: (progress: MailboxComposeProgress) => Promise<void> | void,
): Promise<MailboxReplyJobResult> {
  await onProgress?.("CONFIRMING");
  const mailbox = await prisma.mailbox.findFirst({
    where: {
      id: input.mailboxId,
      tenantId: input.tenantId,
      storeId: input.storeId,
      isActive: true,
    },
  });
  if (!mailbox?.rtQueueId) throw new Error("mailbox_not_provisioned");
  const credentials = {
    email: mailbox.email,
    appPassword: await getDecryptedAppPassword(mailbox.id),
  };
  let gmail: ReturnType<typeof createGmailAdapter> | undefined;
  const confirmed = await runGmailImapOperation(
    mailbox.id,
    async () => {
      gmail = createGmailAdapter(credentials);
      return confirmGmailMessage({
        rfcMessageId: input.rfcMessageId,
        waitForMessageById: gmail.waitForMessageById,
      });
    },
    {
      onLost: () => {
        void gmail?.closeActiveConnection();
      },
    },
  );
  await enqueueMailboxSync(mailbox.id);
  await onProgress?.("SENT");
  return {
    status: "SENT",
    confirmationStatus: "CONFIRMED",
    gmailMessageId: confirmed.gmailMessageId,
    rfcMessageId: confirmed.rfcMessageId,
  };
}
