import { logAudit } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { getDecryptedAppPassword } from "@/lib/mailboxes/credentials";
import { createGmailAdapter } from "@/lib/mailboxes/gmail-client";
import { confirmGmailThreadReply, sendGmailThreadReply } from "@/lib/mailboxes/gmail-reply";
import {
  buildGmailReplyContext,
  resolveGmailOnlyReplyContext,
} from "@/lib/mailboxes/reply-context";
import { prepareReplyContent } from "@/lib/mailboxes/reply-content";
import { htmlToReadableText, isHtmlEmail } from "@/lib/mailboxes/email-body-renderer";
import { mailboxResponseMetrics } from "@/lib/mailboxes/response-metrics";
import {
  enqueueMailboxReplyConfirmation,
  type MailboxReplyConfirmationJobPayload,
  type MailboxReplyJobPayload,
  type MailboxReplyJobResult,
} from "@/lib/mailboxes/queue";
import { comment, getTicketTransactions } from "@/lib/rt/client";
import { getStorage } from "@/lib/storage/local-disk";

type ConversationToken = { raw: string; rtTicketId?: number; conversationId?: string };

export type MailboxReplyProgress = "VALIDATING" | "CONNECTING" | "SENDING" | "CONFIRMING" | "SENT" | "UNKNOWN";

function parseConversationToken(raw: string): ConversationToken | null {
  if (raw.startsWith("gmail:")) {
    const conversationId = raw.slice("gmail:".length);
    return conversationId ? { raw, conversationId } : null;
  }
  const rtTicketId = Number(raw);
  return Number.isSafeInteger(rtTicketId) && rtTicketId > 0 ? { raw, rtTicketId } : null;
}

function conversationWhere(mailboxId: string, token: ConversationToken) {
  return token.rtTicketId
    ? { mailboxId, rtTicketId: token.rtTicketId }
    : { mailboxId, id: token.conversationId };
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function transportErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : "";
}

function isReadbackUncertain(code: string): boolean {
  return [
    "gmail_reply_not_found",
    "gmail_reply_not_in_sent",
    "gmail_reply_thread_mismatch",
  ].includes(code);
}

function unknownResult(
  code: string,
  message = code,
  extra: Pick<MailboxReplyJobResult, "rfcMessageId" | "confirmationStatus"> = {},
): MailboxReplyJobResult {
  return {
    status: "UNKNOWN",
    errorCode: code,
    errorMessage: message,
    ...extra,
  };
}

function summarizeMessagePreview(body: string | null | undefined, contentType?: string | null): string | null {
  const trimmed = body?.trim();
  if (!trimmed) return null;
  const text = (isHtmlEmail(contentType, trimmed) ? htmlToReadableText(trimmed) : trimmed)
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > 180 ? `${text.slice(0, 180)}...` : text;
}

type MailboxRecord = NonNullable<Awaited<ReturnType<typeof prisma.mailbox.findFirst>>>;
type ConversationRecord = NonNullable<Awaited<ReturnType<typeof prisma.mailboxConversation.findFirst>>>;
type ComposerAttachmentRecord = Awaited<ReturnType<typeof prisma.mailboxComposerAttachment.findMany>>[number];
type PreparedReply = ReturnType<typeof prepareReplyContent>;

async function persistMailboxReply({
  input,
  mailbox,
  conversation,
  preparedReply,
  sent,
  composerAttachments,
}: {
  input: Pick<MailboxReplyJobPayload, "tenantId" | "actorUserId" | "storeId" | "attachmentIds">;
  mailbox: MailboxRecord;
  conversation: ConversationRecord;
  preparedReply: PreparedReply;
  sent: Awaited<ReturnType<typeof confirmGmailThreadReply>>;
  composerAttachments: ComposerAttachmentRecord[];
}): Promise<void> {
  const existingLink = await prisma.gmailMessageLink.findUnique({
    where: {
      mailboxId_gmailMessageId: {
        mailboxId: mailbox.id,
        gmailMessageId: sent.gmailMessageId,
      },
    },
    select: { id: true },
  });
  const alreadyPersisted = Boolean(existingLink);
  const outboundLink = existingLink ?? await prisma.gmailMessageLink.create({
      data: {
        mailboxId: mailbox.id,
        conversationId: conversation.id,
        gmailMessageId: sent.gmailMessageId,
        gmailThreadId: sent.gmailThreadId,
        rfcMessageId: sent.rfcMessageId,
        imapUid: sent.uid,
        uidValidity: sent.uidValidity,
        rtTicketId: conversation.rtTicketId,
        direction: "OUTBOUND",
        gmailInternalDate: sent.internalDate,
        body: preparedReply.html ?? preparedReply.text,
        contentType: preparedReply.contentType,
      },
    });
  if (composerAttachments.length > 0) {
    await prisma.mailboxComposerAttachment.updateMany({
      where: { id: { in: composerAttachments.map((attachment) => attachment.id) } },
      data: {
        state: "SENT",
        gmailMessageId: sent.gmailMessageId,
      },
    });
  }

  const repliedAt = sent.internalDate;
  await mailboxResponseMetrics.recordAdminReply({
    conversationId: conversation.id,
    adminReplyMessageLinkId: outboundLink.id,
    actorUserId: input.actorUserId,
    repliedAt,
  });

  // A mailbox sync can discover the outbound message before this confirmation
  // job. In that case the link and response cycle are already recorded; this
  // call only enriches an actorless completion and avoids duplicate counters.
  if (alreadyPersisted) return;

  if (conversation.rtTicketId != null) {
    await comment(conversation.rtTicketId, {
      content: [
        "App-sent Gmail reply recorded.",
        `Gmail-Message-ID: ${sent.rfcMessageId}`,
        `Gmail-Thread-ID: ${sent.gmailThreadId}`,
        "",
        preparedReply.html ?? preparedReply.text,
      ].join("\n"),
      contentType: preparedReply.contentType,
    });
  }

  await prisma.mailboxConversation.update({
    where: { id: conversation.id },
    data: {
      articleCount: { increment: 1 },
      rtLastUpdatedAt: repliedAt,
      lastActivityAt: repliedAt,
      latestMessagePreview: summarizeMessagePreview(preparedReply.text, "text/plain"),
    },
  });

  await logAudit({
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    action: "mailbox.reply",
    resourceType: conversation.rtTicketId != null ? "rt_ticket" : "mailbox_conversation",
    resourceId: conversation.rtTicketId != null ? String(conversation.rtTicketId) : conversation.id,
    metadata: { mailboxId: mailbox.id, storeId: input.storeId, queued: true, confirmed: true },
  });
}

/**
 * Performs the slow, network-bound part of a reply. The queue payload contains
 * attachment IDs only; credentials and file buffers are loaded inside the
 * worker and never serialized into Redis.
 */
export async function processMailboxReplyJob(
  input: MailboxReplyJobPayload,
  onProgress?: (progress: MailboxReplyProgress) => Promise<void> | void,
): Promise<MailboxReplyJobResult> {
  const token = parseConversationToken(input.conversationToken);
  if (!token) throw new Error("conversation_not_found");
  await onProgress?.("VALIDATING");
  const contextDbStartedAt = Date.now();

  const mailbox = await prisma.mailbox.findFirst({
    where: {
      id: input.mailboxId,
      tenantId: input.tenantId,
      storeId: input.storeId,
      isActive: true,
    },
  });
  if (!mailbox?.rtQueueId) throw new Error("mailbox_not_provisioned");

  const conversation = await prisma.mailboxConversation.findFirst({
    where: conversationWhere(mailbox.id, token),
  });
  if (!conversation) throw new Error("conversation_not_found");

  const preparedReply = prepareReplyContent({ text: input.text, html: input.html });
  const inboundMessageLinks = await prisma.gmailMessageLink.findMany({
    where: {
      mailboxId: mailbox.id,
      conversationId: conversation.id,
      direction: "INBOUND",
      rfcMessageId: { not: null },
    },
    orderBy: { createdAt: "asc" },
    select: { rfcMessageId: true, createdAt: true },
  });

  const composerAttachments = input.attachmentIds.length
    ? await prisma.mailboxComposerAttachment.findMany({
        where: {
          id: { in: input.attachmentIds },
          mailboxId: mailbox.id,
          conversationId: conversation.id,
          uploadedById: input.actorUserId,
          state: "READY",
        },
      })
    : [];
  if (input.attachmentIds.length !== composerAttachments.length) {
    throw new Error("reply_attachments_unavailable");
  }

  const contextDbMs = Date.now() - contextDbStartedAt;

  let credentials: { email: string; appPassword: string } | null = null;
  const loadCredentials = async () => {
    credentials ??= {
      email: mailbox.email,
      appPassword: await getDecryptedAppPassword(mailbox.id),
    };
    return credentials;
  };
  let replyContext: ReturnType<typeof buildGmailReplyContext> | null = null;
  let cacheFallbackStartedAt: number | null = null;
  let cacheFallbackMs: number | null = null;
  const contextResolutionStartedAt = Date.now();
  if (conversation.rtTicketId != null) {
    const threads = await getTicketTransactions(conversation.rtTicketId);
    if (!threads.ok || !threads.data) throw new Error("mailbox_upstream_unavailable");
    replyContext = buildGmailReplyContext({
      mailboxEmail: mailbox.email,
      ticketId: conversation.rtTicketId,
      threads: threads.data.items,
      inboundMessageLinks,
      fallbackCustomerEmail: conversation.senderEmail,
      fallbackSubject: conversation.subject,
    });
  } else {
    replyContext = await resolveGmailOnlyReplyContext({
      mailboxEmail: mailbox.email,
      customerEmail: conversation.senderEmail,
      subject: conversation.subject,
      inboundMessageLinks,
      loadLiveMessages: async () => {
        cacheFallbackStartedAt = Date.now();
        const gmail = createGmailAdapter(await loadCredentials());
        try {
          return (await gmail.lookupKnownThread(conversation.gmailThreadId)).messages;
        } finally {
          cacheFallbackMs = Date.now() - (cacheFallbackStartedAt ?? Date.now());
        }
      },
    });
  }
  console.info(
    `[MailboxReplyTiming] phase=context mailboxId=${mailbox.id} conversationId=${conversation.id}`
      + ` dbContextMs=${contextDbMs} replyContextMs=${Date.now() - contextResolutionStartedAt}`
      + ` cacheFallback=${cacheFallbackStartedAt !== null} cacheFallbackMs=${cacheFallbackMs ?? 0}`,
  );
  if (!replyContext) throw new Error("conversation_missing_reply_headers");
  if (
    conversation.rtTicketId == null
    && conversation.senderEmail?.trim().toLowerCase() !== replyContext.to.trim().toLowerCase()
  ) {
    await prisma.mailboxConversation.update({
      where: { id: conversation.id },
      data: { senderEmail: replyContext.to },
    });
  }

  const attachmentPayload = await Promise.all(
    composerAttachments.map(async (attachment) => ({
      filename: attachment.filename,
      contentType: attachment.contentType,
      content: await getStorage().getBuffer(attachment.storagePath),
    })),
  );

  await onProgress?.("CONNECTING");
  const gmailCredentials = await loadCredentials();
  await onProgress?.("SENDING");
  const smtpStartedAt = Date.now();
  let sent: Awaited<ReturnType<typeof sendGmailThreadReply>>;
  try {
    sent = await sendGmailThreadReply({
      credentials: gmailCredentials,
      to: replyContext.to,
      fromName: mailbox.email,
      subject: replyContext.subject,
      text: preparedReply.text,
      html: preparedReply.html ?? undefined,
      attachments: attachmentPayload.length ? attachmentPayload : undefined,
      gmailThreadId: conversation.gmailThreadId,
      latestExternalMessageId: replyContext.latestExternalMessageId,
      references: replyContext.references,
    });
    console.info(
      `[MailboxReplyTiming] phase=smtp mailboxId=${mailbox.id} conversationId=${conversation.id}`
        + ` durationMs=${Date.now() - smtpStartedAt} status=accepted`,
    );
  } catch (error) {
    const code = errorCode(error);
    const transportCode = transportErrorCode(error);
    console.warn(
      `[MailboxReplyTiming] phase=smtp mailboxId=${mailbox.id} conversationId=${conversation.id}`
        + ` durationMs=${Date.now() - smtpStartedAt} status=error code=${transportCode || errorCode(error)}`,
    );
    if (["ETIMEDOUT", "ESOCKET", "ECONNECTION", "ECONNRESET", "EPIPE"].includes(transportCode)) {
      await onProgress?.("UNKNOWN");
      return unknownResult(code || transportCode || "gmail_reply_transport_uncertain");
    }
    throw error;
  }

  const confirmationPayload: MailboxReplyConfirmationJobPayload = {
    sendJobId: `reply-${input.idempotencyKey}`,
    tenantId: input.tenantId,
    actorUserId: input.actorUserId,
    storeId: input.storeId,
    mailboxId: mailbox.id,
    conversationId: conversation.id,
    gmailThreadId: conversation.gmailThreadId,
    rfcMessageId: sent.rfcMessageId,
    text: preparedReply.text,
    ...(preparedReply.html ? { html: preparedReply.html } : {}),
    contentType: preparedReply.contentType,
    attachmentIds: input.attachmentIds,
  };
  try {
    const confirmationJob = await enqueueMailboxReplyConfirmation(confirmationPayload);
    if (!confirmationJob.id) {
      return {
        status: "ACCEPTED",
        confirmationStatus: "UNKNOWN",
        errorCode: "reply_confirmation_enqueue_failed",
        errorMessage: "Reply was accepted by SMTP, but confirmation could not be queued.",
        rfcMessageId: sent.rfcMessageId,
      };
    }
    return {
      status: "ACCEPTED",
      confirmationStatus: "PENDING",
      rfcMessageId: sent.rfcMessageId,
      confirmationJobId: String(confirmationJob.id),
    };
  } catch (error) {
    return {
      status: "ACCEPTED",
      confirmationStatus: "UNKNOWN",
      errorCode: "reply_confirmation_enqueue_failed",
      errorMessage: errorCode(error),
      rfcMessageId: sent.rfcMessageId,
    };
  }
}

export async function processMailboxReplyConfirmationJob(
  input: MailboxReplyConfirmationJobPayload,
  onProgress?: (progress: MailboxReplyProgress) => Promise<void> | void,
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

  const conversation = await prisma.mailboxConversation.findFirst({
    where: { id: input.conversationId, mailboxId: mailbox.id },
  });
  if (!conversation) throw new Error("conversation_not_found");

  const composerAttachments = input.attachmentIds.length
    ? await prisma.mailboxComposerAttachment.findMany({
        where: {
          id: { in: input.attachmentIds },
          mailboxId: mailbox.id,
          conversationId: conversation.id,
          uploadedById: input.actorUserId,
          state: { in: ["READY", "SENT"] },
        },
      })
    : [];
  if (input.attachmentIds.length !== composerAttachments.length) {
      return unknownResult("reply_attachments_unavailable", "Reply attachments are no longer available.", {
        rfcMessageId: input.rfcMessageId,
        confirmationStatus: "UNKNOWN",
      });
  }

  const credentials = {
    email: mailbox.email,
    appPassword: await getDecryptedAppPassword(mailbox.id),
  };
  const gmail = createGmailAdapter(credentials);
  const imapConfirmationStartedAt = Date.now();
  let sent: Awaited<ReturnType<typeof confirmGmailThreadReply>>;
  try {
    sent = await confirmGmailThreadReply({
      rfcMessageId: input.rfcMessageId,
      gmailThreadId: input.gmailThreadId,
      waitForMessageById: gmail.waitForMessageById,
    });
    console.info(
      `[MailboxReplyTiming] phase=imap-confirmation mailboxId=${mailbox.id} conversationId=${conversation.id}`
        + ` durationMs=${Date.now() - imapConfirmationStartedAt} status=confirmed`,
    );
  } catch (error) {
    const code = errorCode(error);
    const transportCode = transportErrorCode(error);
    console.warn(
      `[MailboxReplyTiming] phase=imap-confirmation mailboxId=${mailbox.id} conversationId=${conversation.id}`
        + ` durationMs=${Date.now() - imapConfirmationStartedAt} status=unknown code=${transportCode || code}`,
    );
    if (
      isReadbackUncertain(code)
      || ["ETIMEDOUT", "ESOCKET", "ECONNECTION", "ECONNRESET", "EPIPE"].includes(transportCode)
    ) {
      await onProgress?.("UNKNOWN");
      return unknownResult(code || transportCode || "gmail_reply_transport_uncertain", code, {
        rfcMessageId: input.rfcMessageId,
        confirmationStatus: "UNKNOWN",
      });
    }
    throw error;
  }

  const preparedReply = prepareReplyContent({ text: input.text, html: input.html });
  try {
    await persistMailboxReply({
      input,
      mailbox,
      conversation,
      preparedReply,
      sent,
      composerAttachments,
    });
  } catch (error) {
    const code = errorCode(error);
    await onProgress?.("UNKNOWN");
    return unknownResult("reply_persistence_failed", code, {
      rfcMessageId: input.rfcMessageId,
      confirmationStatus: "UNKNOWN",
    });
  }

  await onProgress?.("SENT");
  return {
    status: "SENT",
    confirmationStatus: "CONFIRMED",
    gmailMessageId: sent.gmailMessageId,
    rfcMessageId: sent.rfcMessageId,
  };
}
