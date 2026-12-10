import { randomUUID } from "node:crypto";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import {
  COMPOSE_MAX_ATTACHMENTS,
  composeAttachmentError,
} from "@/lib/mailboxes/compose-message";
import { conversationListOrderBy } from "@/lib/mailboxes/conversation-list-order";
import { normalizeMailboxConversationListRow } from "@/lib/mailboxes/conversation-list-snapshot";
import { deriveConversationReplyState } from "@/lib/mailboxes/conversation-reply-state";
import { getDecryptedAppPassword } from "@/lib/mailboxes/credentials";
import { isAutomatedInboundMessage } from "@/lib/mailboxes/customer-identity";
import { htmlToReadableText, isHtmlEmail } from "@/lib/mailboxes/email-body-renderer";
import { loadInboundAttachmentForMailbox } from "@/lib/mailboxes/gmail-inbound-attachment-download";
import { persistInboundGmailAttachments } from "@/lib/mailboxes/gmail-inbound-attachments";
import {
  type GmailThreadAttachment,
  groupComposerAttachmentsByMessageId,
  groupInboundAttachmentsByMessageId,
  mergeThreadAttachmentsByMessageId,
} from "@/lib/mailboxes/gmail-thread-attachments";
import { inspectGmailThreadCache } from "@/lib/mailboxes/gmail-thread-cache";
import {
  fetchGmailThreadMessages,
  type GmailThreadFetchResult,
  persistFetchedGmailThreadBodies,
} from "@/lib/mailboxes/gmail-thread-fetch";
import { parseEmailIdentity } from "@/lib/mailboxes/identity";
import { createArchiveOperation, createLabelOperation, normalizeGmailLabelName } from "@/lib/mailboxes/labels";
import {
  enqueueGmailThreadAction,
  enqueueGmailThreadRepair,
  enqueueMailboxCompose,
  enqueueMailboxReply,
  type MailboxComposeConfirmationJobPayload,
  type MailboxComposeJobPayload,
  type MailboxReplyConfirmationJobPayload,
  type MailboxReplyJobPayload,
  type MailboxReplyJobResult,
} from "@/lib/mailboxes/queue";
import type { PreparedReplyContent } from "@/lib/mailboxes/reply-content";
import { prepareReplyContent } from "@/lib/mailboxes/reply-content";
import {
  deriveMailboxReplyStatus,
  type MailboxReplyConfirmationStatus,
  type MailboxReplyDeliveryStatus,
  type MailboxReplyQueueState,
} from "@/lib/mailboxes/reply-status";
import { buildMonthlyResponseSummary, buildResponseSummary, mailboxResponseMetrics } from "@/lib/mailboxes/response-metrics";
import { MAILBOX_RESPONSE_TIME_ZONE } from "@/lib/mailboxes/response-time-policy";
import type { GmailMessageMetadata } from "@/lib/mailboxes/types";
import {
  composeMessageSchema,
  createLabelSchema,
  internalNoteSchema,
  renameLabelSchema,
  replaceConversationLabelsSchema,
  replySchema,
  statusSchema,
  updateLabelColorSchema,
} from "@/lib/mailboxes/validation";
import {
  getMailboxReplyConfirmationQueue,
  getMailboxReplyQueue,
} from "@/lib/queue/queue";
import {
  getTicket,
  getTicketAttachmentDetails,
  getTicketTransactions,
  updateTicketStatus,
} from "@/lib/rt/client";
import { normalizeRtTicket } from "@/lib/rt/normalizers";
import { provisionMailbox } from "@/lib/rt/provisioning";
import { enrichThreadsForDisplay } from "@/lib/rt/thread-display";
import type { AppStatus } from "@/lib/rt/types";
import { getStorage } from "@/lib/storage/local-disk";

function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function errorJson(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

const GMAIL_DETAIL_TIMEOUT_MS = 12_000;

function summarizeMessagePreview(body: string | null | undefined, contentType?: string | null): string | null {
  const trimmed = body?.trim();
  if (!trimmed) return null;
  const text = (isHtmlEmail(contentType, trimmed) ? htmlToReadableText(trimmed) : trimmed)
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > 180 ? `${text.slice(0, 180)}...` : text;
}

function parsePath(segments: string[]): string {
  return `/${segments.join("/")}`;
}

type ConversationToken = { raw: string; rtTicketId?: number; conversationId?: string };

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

function normalizeGmailThreadMessage(input: {
  message: GmailMessageMetadata;
  conversationId: string | number;
  fallbackSubject?: string | null;
  mailboxEmail: string;
  attachmentsByGmailMessageId: ReadonlyMap<string, GmailThreadAttachment[]>;
}) {
  const mailboxEmail = input.mailboxEmail.toLowerCase();
  const fromEmail = input.message.fromEmail?.toLowerCase();
  return {
    id: `gmail-${input.message.gmailMessageId}`,
    conversationId: input.conversationId,
    subject: input.message.subject ?? input.fallbackSubject ?? undefined,
    body: input.message.body ?? "",
    contentType: input.message.contentType ?? "text/plain",
    from: input.message.fromName && input.message.fromEmail ? `${input.message.fromName} <${input.message.fromEmail}>` : input.message.fromEmail,
    to: input.message.toName && input.message.toEmail ? `${input.message.toName} <${input.message.toEmail}>` : input.message.toEmail,
    cc: "",
    type: fromEmail === mailboxEmail ? "app_reply" : "email",
    sender: input.message.fromEmail,
    internal: false,
    hidden: false,
    displayType: fromEmail === mailboxEmail ? "app_reply" as const : "email" as const,
    attachments: input.attachmentsByGmailMessageId.get(input.message.gmailMessageId) ?? [],
    createdAt: input.message.internalDate.toISOString(),
  };
}

function normalizeCachedGmailThreadMessage(input: {
  link: {
    gmailMessageId: string;
    gmailInternalDate: Date | null;
    createdAt: Date;
    fromName: string | null;
    fromEmail: string | null;
    toName: string | null;
    toEmail: string | null;
    body: string | null;
    contentType: string | null;
    direction: "INBOUND" | "OUTBOUND";
    attachmentsScannedAt: Date | null;
    attachmentScanVersion: number;
  };
  conversationId: string | number;
  fallbackSubject?: string | null;
  attachmentsByGmailMessageId: ReadonlyMap<string, GmailThreadAttachment[]>;
}) {
  const from =
    input.link.fromName && input.link.fromEmail
      ? `${input.link.fromName} <${input.link.fromEmail}>`
      : (input.link.fromEmail ?? undefined);
  const to =
    input.link.toName && input.link.toEmail
      ? `${input.link.toName} <${input.link.toEmail}>`
      : (input.link.toEmail ?? undefined);
  return {
    id: `gmail-${input.link.gmailMessageId}`,
    conversationId: input.conversationId,
    subject: input.fallbackSubject ?? undefined,
    body: input.link.body ?? "",
    contentType: input.link.contentType ?? "text/plain",
    from,
    to,
    cc: "",
    type: input.link.direction === "OUTBOUND" ? "app_reply" : "email",
    sender: input.link.fromEmail ?? undefined,
    internal: false,
    hidden: false,
    displayType: input.link.direction === "OUTBOUND" ? "app_reply" as const : "email" as const,
    attachments: input.attachmentsByGmailMessageId.get(input.link.gmailMessageId) ?? [],
    createdAt: (input.link.gmailInternalDate ?? input.link.createdAt).toISOString(),
  };
}

type CachedGmailThread = {
  links: Array<{
    id: string;
    gmailMessageId: string;
    gmailInternalDate: Date | null;
    createdAt: Date;
    fromName: string | null;
    fromEmail: string | null;
    toName: string | null;
    toEmail: string | null;
    body: string | null;
    contentType: string | null;
    direction: "INBOUND" | "OUTBOUND";
    attachmentsScannedAt: Date | null;
    attachmentScanVersion: number;
  }>;
  complete: boolean;
  needsRefresh: boolean;
  needsAttachmentRepair: boolean;
};

async function cachedGmailThreadMessages(
  mailboxId: string,
  conversationId: string,
  expectedCount: number | null | undefined,
): Promise<CachedGmailThread> {
  const links = await prisma.gmailMessageLink.findMany({
    where: {
      mailboxId,
      conversationId,
      body: { not: null },
    },
    orderBy: [{ gmailInternalDate: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      gmailMessageId: true,
      gmailInternalDate: true,
      createdAt: true,
      fromName: true,
      fromEmail: true,
      toName: true,
      toEmail: true,
      body: true,
      contentType: true,
      direction: true,
      attachmentsScannedAt: true,
      attachmentScanVersion: true,
    },
  });
  return { links, ...inspectGmailThreadCache(links, expectedCount) };
}

async function conversationGmailAttachments(input: {
  mailboxId: string;
  conversationId: string;
  storeId: string;
}): Promise<Map<string, GmailThreadAttachment[]>> {
  const [sentComposerAttachments, inboundAttachments] = await Promise.all([
    prisma.mailboxComposerAttachment.findMany({
      where: {
        mailboxId: input.mailboxId,
        conversationId: input.conversationId,
        state: "SENT",
        gmailMessageId: { not: null },
      },
      select: {
        id: true,
        gmailMessageId: true,
        filename: true,
        contentType: true,
        byteSize: true,
        storagePath: true,
      },
    }),
    prisma.gmailMessageAttachment.findMany({
      where: {
        mailboxId: input.mailboxId,
        state: "AVAILABLE",
        gmailMessageLink: {
          mailboxId: input.mailboxId,
          conversationId: input.conversationId,
        },
      },
      select: {
        id: true,
        filename: true,
        contentType: true,
        byteSize: true,
        gmailMessageLink: {
          select: { gmailMessageId: true },
        },
      },
    }),
  ]);
  const composerByMessageId = groupComposerAttachmentsByMessageId(
    sentComposerAttachments,
    (storagePath) => getStorage().getPublicUrl(storagePath),
  );
  const inboundByMessageId = groupInboundAttachmentsByMessageId(
    inboundAttachments.map((attachment) => ({
      ...attachment,
      gmailMessageId: attachment.gmailMessageLink.gmailMessageId,
    })),
    (attachmentId) =>
      `/api/mailbox-proxy/message-attachments/${encodeURIComponent(attachmentId)}?storeId=${encodeURIComponent(input.storeId)}&mailboxId=${encodeURIComponent(input.mailboxId)}`,
  );
  return mergeThreadAttachmentsByMessageId(composerByMessageId, inboundByMessageId);
}

function enqueueGmailThreadRepairIfNeeded(input: {
  mailboxId: string;
  conversationId: string;
  gmailThreadId: string;
}) {
  void enqueueGmailThreadRepair(input).catch((error) => {
    console.warn("[MailboxProxy] Gmail thread repair enqueue failed", {
      ...input,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

async function repairResponseMetricFromGmailThread(input: {
  tenantId: string;
  storeId: string;
  mailboxId: string;
  mailboxEmail: string;
  conversationId: string;
  messages: Array<Pick<GmailMessageMetadata, "gmailMessageId" | "internalDate" | "fromEmail" | "subject"> & {
    direction?: "INBOUND" | "OUTBOUND";
    sourceLinkId?: string | null;
  }>;
}) {
  const mailboxEmail = input.mailboxEmail.trim().toLowerCase();
  const ordered = [...input.messages].sort((left, right) => left.internalDate.getTime() - right.internalDate.getTime());
  const linkedRows = await prisma.gmailMessageLink.findMany({
    where: {
      conversationId: input.conversationId,
      gmailMessageId: { in: ordered.map((message) => message.gmailMessageId) },
    },
    select: { id: true, gmailMessageId: true },
  });
  const linkIdByGmailMessageId = new Map(linkedRows.map((link) => [link.gmailMessageId, link.id]));
  let responseStartedAt: Date | null = null;
  let latestAdminReplyAt: Date | null = null;
  for (const message of ordered) {
    const direction = message.direction
      ?? (message.fromEmail?.trim().toLowerCase() === mailboxEmail ? "OUTBOUND" : "INBOUND");
    const sourceLinkId = message.sourceLinkId ?? linkIdByGmailMessageId.get(message.gmailMessageId) ?? null;
    if (direction === "OUTBOUND") {
      latestAdminReplyAt = message.internalDate;
      await mailboxResponseMetrics.recordAdminReply({
        conversationId: input.conversationId,
        adminReplyMessageLinkId: sourceLinkId,
        actorUserId: null,
        repliedAt: message.internalDate,
      });
      continue;
    }
    if (
      message.fromEmail?.trim().toLowerCase() === mailboxEmail
      || isAutomatedInboundMessage({
        messageFromEmail: message.fromEmail,
        messageSubject: message.subject,
      })
    ) continue;
    responseStartedAt = message.internalDate;
    await mailboxResponseMetrics.recordCustomerMessage({
      tenantId: input.tenantId,
      storeId: input.storeId,
      mailboxId: input.mailboxId,
      conversationId: input.conversationId,
      customerMessageLinkId: sourceLinkId,
      messageAt: message.internalDate,
    });
  }
  return { responseStartedAt, latestAdminReplyAt };
}

async function resolveGmailConversation(
  request: NextRequest,
  tenantId: string,
  conversationToken: string,
) {
  const token = parseConversationToken(conversationToken);
  if (!token) return errorJson("Conversation not found", 404);
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const conversation = await prisma.mailboxConversation.findFirst({
    where: conversationWhere(mailbox.id, token),
     select: {
       id: true,
       gmailThreadId: true,
       isUnread: true,
       rtTicketId: true,
       senderEmail: true,
       lastActivityAt: true,
     },
  });
  if (!conversation?.gmailThreadId) return errorJson("Conversation not found", 404);
  return { storeId, mailbox, conversation };
}

async function requireStoreAccess(tenantId: string, storeId: string) {
  return prisma.store.findFirst({
    // Shopify/Printify health must not block an independently active mailbox.
    where: { id: storeId, tenantId, deletedAt: null },
    select: { id: true },
  });
}

async function requireMailbox(tenantId: string, storeId: string, mailboxId: string) {
  return prisma.mailbox.findFirst({
    where: { id: mailboxId, tenantId, storeId, isActive: true },
    include: {
      labels: {
        where: { state: "ACTIVE" },
        orderBy: { name: "asc" },
      },
    },
  });
}

async function requireProvisionedMailbox(tenantId: string, storeId: string, mailboxId: string) {
  return requireMailbox(tenantId, storeId, mailboxId);
}

function extractStoreId(searchParams: URLSearchParams): string | NextResponse {
  const raw = searchParams.get("storeId");
  return raw ? raw : errorJson("storeId is required", 422);
}

function extractMailboxId(searchParams: URLSearchParams): string | NextResponse {
  const raw = searchParams.get("mailboxId");
  return raw ? raw : errorJson("mailboxId is required", 422);
}

function pageNumber(value: string | null): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
}

function pageSize(value: string | null): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, 100) : 25;
}

function monthRange(value: string | null) {
  const month = value && /^\d{4}-\d{2}$/.test(value)
    ? value
    : formatInTimeZone(new Date(), MAILBOX_RESPONSE_TIME_ZONE, "yyyy-MM");
  const [year, monthNumber] = month.split("-").map(Number);
  const nextMonth = monthNumber === 12
    ? `${year + 1}-01`
    : `${year}-${String(monthNumber + 1).padStart(2, "0")}`;
  const from = fromZonedTime(`${month}-01T00:00:00.000`, MAILBOX_RESPONSE_TIME_ZONE);
  const to = fromZonedTime(`${nextMonth}-01T00:00:00.000`, MAILBOX_RESPONSE_TIME_ZONE);
  return { month, from, to };
}

function parseRangeBoundary(value: string, endOfDay: boolean) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const start = fromZonedTime(`${value}T00:00:00.000`, MAILBOX_RESPONSE_TIME_ZONE);
    return endOfDay ? new Date(start.getTime() + 24 * 60 * 60 * 1000) : start;
  }
  if (value.includes("T")) return new Date(value);
  return null;
}

function dateRange(searchParams: URLSearchParams) {
  const fromValue = searchParams.get("from");
  const toValue = searchParams.get("to");
  if (!fromValue || !toValue) return null;
  const from = parseRangeBoundary(fromValue, false);
  const to = parseRangeBoundary(toValue, true);
  if (!from || !to) throw new Error("invalid_date_range");
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
    throw new Error("invalid_date_range");
  }
  return { fromValue, toValue, from, to };
}

function serializeOverdueResponseMetric(metric: {
  customerMessageAt?: Date | null;
  responseStartedAt: Date;
  state?: "PENDING" | "COMPLETED";
  currentCycleId?: string | null;
  startDeferred?: boolean;
  latestAdminReplyAt: Date | null;
  latestAdminReplyActorUserId?: string | null;
  responseDurationMs: bigint | null;
  conversation?: {
    rtTicketId: number | null;
    subject: string | null;
    senderName: string | null;
    senderEmail: string | null;
  } | null;
}) {
  return {
    id: metric.conversation?.rtTicketId ?? null,
    subject: metric.conversation?.subject ?? null,
    fromName: metric.conversation?.senderName ?? null,
    fromEmail: metric.conversation?.senderEmail ?? null,
    customerMessageAt: (metric.customerMessageAt ?? metric.responseStartedAt).toISOString(),
    responseStartedAt: metric.responseStartedAt.toISOString(),
    state: metric.state ?? (metric.latestAdminReplyAt ? "COMPLETED" : "PENDING"),
    currentCycleId: metric.currentCycleId ?? null,
    startDeferred: metric.startDeferred ?? false,
    latestAdminReplyAt: metric.latestAdminReplyAt?.toISOString() ?? null,
    latestAdminReplyActorUserId: metric.latestAdminReplyActorUserId ?? null,
    responseDurationMs: metric.responseDurationMs?.toString() ?? null,
  };
}

function safeAttachmentFilename(value: string) {
  return value.replace(/[^\w.\- ()]/g, "_").slice(0, 180) || "attachment";
}

function composerAttachmentStoragePath(input: {
  tenantId: string;
  mailboxId: string;
  conversationId: string;
  attachmentId: string;
  filename: string;
}) {
  return [
    "mailboxes",
    input.tenantId,
    input.mailboxId,
    input.conversationId,
    "composer-attachments",
    `${input.attachmentId}-${safeAttachmentFilename(input.filename)}`,
  ].join("/");
}

function composeMessageAttachmentStoragePath(input: {
  tenantId: string;
  mailboxId: string;
  idempotencyKey: string;
  attachmentId: string;
  filename: string;
}) {
  return [
    "mailboxes",
    input.tenantId,
    input.mailboxId,
    "compose-pending",
    input.idempotencyKey,
    `${input.attachmentId}-${safeAttachmentFilename(input.filename)}`,
  ].join("/");
}

function mailboxConversationWhere(input: {
  mailboxId: string;
  status?: AppStatus;
  labelId?: string | null;
  q?: string;
}) {
  const trimmedQ = input.q?.trim();
  return {
    mailboxId: input.mailboxId,
    ...(trimmedQ
      ? {
          OR: [
            { subject: { contains: trimmedQ, mode: "insensitive" as const } },
            { senderEmail: { contains: trimmedQ, mode: "insensitive" as const } },
            { senderName: { contains: trimmedQ, mode: "insensitive" as const } },
            { latestMessagePreview: { contains: trimmedQ, mode: "insensitive" as const } },
          ],
        }
      : {
          ...(input.status ? { status: input.status } : {}),
          ...(input.labelId
            ? {
                labels: {
                  some: {
                    labelId: input.labelId,
                  },
                },
              }
            : {}),
        }),
  };
}

async function handler(
  request: NextRequest,
  { params }: { params: Promise<{ path?: string[] }> },
) {
  const guard = await requireFeature("mailboxes");
  if (guard.response) return guard.response;
  const { session } = guard;

  const { path: pathSegments } = await params;
  if (!pathSegments?.length) return errorJson("Invalid proxy path", 400);

  const proxyPath = parsePath(pathSegments);
  const method = request.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

  if (method === "GET" && proxyPath === "/mailboxes") {
    return handleListMailboxes(request, session.tenantId);
  }
  if (method === "GET" && proxyPath === "/conversations") {
    return handleListConversations(request, session.tenantId);
  }
  if (method === "GET" && proxyPath === "/labels") {
    return handleListLabels(request, session.tenantId);
  }
  if (method === "GET" && proxyPath === "/response-metrics/summary") {
    return handleResponseMetricSummary(request, session.tenantId);
  }
  if (method === "GET" && proxyPath === "/response-metrics/overdue") {
    return handleOverdueResponseMetrics(request, session.tenantId);
  }
  if (method === "POST" && proxyPath === "/labels") {
    return handleCreateLabel(request, session.tenantId, session.id);
  }

  const inboundAttachmentMatch = proxyPath.match(/^\/message-attachments\/([^/]+)$/);
  if (method === "GET" && inboundAttachmentMatch) {
    return handleGetInboundAttachment(request, session.tenantId, inboundAttachmentMatch[1]);
  }

  const labelColorMatch = proxyPath.match(/^\/labels\/([^/]+)\/color$/);
  if (method === "PATCH" && labelColorMatch) {
    return handleUpdateLabelColor(request, session.tenantId, labelColorMatch[1]);
  }

  const labelMatch = proxyPath.match(/^\/labels\/([^/]+)$/);
  if (method === "PUT" && labelMatch) {
    return handleRenameLabel(request, session.tenantId, session.id, labelMatch[1]);
  }
  if (method === "DELETE" && labelMatch) {
    return handleDeleteLabel(request, session.tenantId, session.id, labelMatch[1]);
  }

  const detailMatch = proxyPath.match(/^\/conversations\/([^/]+)$/);
  if (method === "GET" && detailMatch) {
    return handleGetConversation(request, session.tenantId, detailMatch[1]);
  }
  if (method === "PUT" && detailMatch && /^\d+$/.test(detailMatch[1])) {
    return handleStatusUpdate(request, session.tenantId, session.id, Number(detailMatch[1]));
  }

  const readMatch = proxyPath.match(/^\/conversations\/([^/]+)\/read$/);
  if (method === "POST" && readMatch) {
    return handleMarkConversationRead(request, session.tenantId, readMatch[1]);
  }

  const unreadMatch = proxyPath.match(/^\/conversations\/([^/]+)\/unread$/);
  if (method === "POST" && unreadMatch) {
    return handleMarkConversationUnread(request, session.tenantId, unreadMatch[1]);
  }

  const archiveMatch = proxyPath.match(/^\/conversations\/([^/]+)\/archive$/);
  if (method === "POST" && archiveMatch) {
    return handleArchiveConversation(request, session.tenantId, session.id, archiveMatch[1]);
  }

  const unarchiveMatch = proxyPath.match(/^\/conversations\/([^/]+)\/unarchive$/);
  if (method === "POST" && unarchiveMatch) {
    return handleUnarchiveConversation(request, session.tenantId, session.id, unarchiveMatch[1]);
  }

  const starMatch = proxyPath.match(/^\/conversations\/([^/]+)\/star$/);
  if (method === "POST" && starMatch) {
    return handleStarConversation(request, session.tenantId, session.id, starMatch[1], true);
  }

  const unstarMatch = proxyPath.match(/^\/conversations\/([^/]+)\/unstar$/);
  if (method === "POST" && unstarMatch) {
    return handleStarConversation(request, session.tenantId, session.id, unstarMatch[1], false);
  }

  const spamMatch = proxyPath.match(/^\/conversations\/([^/]+)\/report-spam$/);
  if (method === "POST" && spamMatch) {
    return handleReportConversationSpam(request, session.tenantId, session.id, spamMatch[1]);
  }

  const deleteMatch = proxyPath.match(/^\/conversations\/([^/]+)\/delete$/);
  if (method === "POST" && deleteMatch) {
    return handleDeleteConversation(request, session.tenantId, session.id, deleteMatch[1]);
  }

  const skipSenderMatch = proxyPath.match(/^\/conversations\/([^/]+)\/skip-sender$/);
  if (method === "POST" && skipSenderMatch) {
    return handleSkipSender(request, session.tenantId, session.id, skipSenderMatch[1]);
  }

  const replyMatch = proxyPath.match(/^\/conversations\/([^/]+)\/threads$/);
  if (method === "POST" && replyMatch) {
    return handleReply(request, session.tenantId, session.id, replyMatch[1]);
  }

  const replyJobStatusMatch = proxyPath.match(/^\/conversations\/([^/]+)\/threads\/([^/]+)$/);
  if (method === "GET" && replyJobStatusMatch) {
    return handleReplyJobStatus(
      request,
      session.tenantId,
      replyJobStatusMatch[1],
      replyJobStatusMatch[2],
    );
  }

  if (method === "POST" && proxyPath === "/messages") {
    return handleComposeMessage(request, session.tenantId, session.id);
  }

  const composeJobStatusMatch = proxyPath.match(/^\/messages\/([^/]+)$/);
  if (method === "GET" && composeJobStatusMatch) {
    return handleComposeJobStatus(
      request,
      session.tenantId,
      composeJobStatusMatch[1],
    );
  }

  const internalNoteMatch = proxyPath.match(/^\/conversations\/([^/]+)\/internal-notes$/);
  if (method === "POST" && internalNoteMatch) {
    return handleCreateInternalNote(request, session.tenantId, session.id, internalNoteMatch[1]);
  }

  const attachmentMatch = proxyPath.match(/^\/conversations\/([^/]+)\/attachments$/);
  if (method === "POST" && attachmentMatch) {
    return handleUploadComposerAttachment(request, session.tenantId, session.id, attachmentMatch[1]);
  }

  const labelsMatch = proxyPath.match(/^\/conversations\/([^/]+)\/labels$/);
  if (method === "PUT" && labelsMatch) {
    return handleReplaceConversationLabels(request, session.tenantId, session.id, labelsMatch[1]);
  }

  await logAudit({
    actorUserId: session.id,
    tenantId: session.tenantId,
    action: "mailbox.proxy_rejected",
    resourceType: "mailbox_proxy",
    resourceId: proxyPath,
    metadata: { method },
  });
  return errorJson("Forbidden — unsupported proxy route", 403);
}

async function handleListLabels(request: NextRequest, tenantId: string) {
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or inactive", 403);
  const status = request.nextUrl.searchParams.get("status") as AppStatus | null;
  const effectiveStatus =
    status && ["active", "pending", "closed"].includes(status) ? status : undefined;
  const selectedLabelId = request.nextUrl.searchParams.get("labelId");
  const labels = await prisma.gmailLabel.findMany({
    where: { mailboxId: mailbox.id },
    orderBy: { name: "asc" },
  });
  const selectedLabel = selectedLabelId ? labels.find((label) => label.id === selectedLabelId) : undefined;
  if (selectedLabelId && !selectedLabel) return errorJson("Label not found", 404);
  const countableLabels = labels.filter((label) => label.type === "USER");

  const labelCounts = countableLabels.length > 0
    ? await prisma.conversationLabel.groupBy({
        by: ["labelId"],
        where: {
          label: { type: "USER" },
          conversation: {
            mailboxId: mailbox.id,
            ...(effectiveStatus ? { status: effectiveStatus } : {}),
          },
        },
        _count: { _all: true },
      })
    : [];
  const labelCountMap = new Map(
    labelCounts.map((row) => [row.labelId, row._count._all]),
  );

  return json({
    labels: labels.map((label) => ({
      id: label.id,
      name: label.name,
      type: label.type,
      mutable: label.isMutable,
      state: label.state,
      ...(label.backgroundColor ? { backgroundColor: label.backgroundColor } : {}),
      ...(label.textColor ? { textColor: label.textColor } : {}),
      ...(label.type === "USER" ? { conversationCount: labelCountMap.get(label.id) ?? 0 } : {}),
    })),
  });
}

async function handleResponseMetricSummary(request: NextRequest, tenantId: string) {
  const storeId = request.nextUrl.searchParams.get("storeId") ?? undefined;
  const mailboxId = request.nextUrl.searchParams.get("mailboxId") ?? undefined;
  if (storeId && !await requireStoreAccess(tenantId, storeId)) {
    return errorJson("Forbidden — store not found", 403);
  }
  if (storeId && mailboxId && !await requireMailbox(tenantId, storeId, mailboxId)) {
    return errorJson("Forbidden — mailbox not found or inactive", 403);
  }
  const range = (() => {
    try {
      return dateRange(request.nextUrl.searchParams);
    } catch {
      return "invalid" as const;
    }
  })();
  if (range === "invalid") return errorJson("Invalid date range", 422);
  if (range) {
    const metrics = await mailboxResponseMetrics.listForSummary({
      tenantId,
      storeId,
      mailboxId,
      from: range.from,
      to: range.to,
    });
    return json({
      from: range.fromValue,
      to: range.toValue,
      summary: [buildResponseSummary(`${range.fromValue}..${range.toValue}`, metrics)],
    });
  }
  const { month, from, to } = monthRange(request.nextUrl.searchParams.get("month"));
  const metrics = await mailboxResponseMetrics.listForSummary({ tenantId, storeId, mailboxId, from, to });
  return json({ month, summary: buildMonthlyResponseSummary(metrics) });
}

async function handleOverdueResponseMetrics(request: NextRequest, tenantId: string) {
  const storeId = request.nextUrl.searchParams.get("storeId") ?? undefined;
  const mailboxId = request.nextUrl.searchParams.get("mailboxId") ?? undefined;
  if (storeId && !await requireStoreAccess(tenantId, storeId)) {
    return errorJson("Forbidden — store not found", 403);
  }
  if (storeId && mailboxId && !await requireMailbox(tenantId, storeId, mailboxId)) {
    return errorJson("Forbidden — mailbox not found or inactive", 403);
  }
  const metrics = await mailboxResponseMetrics.listOverdue({
    tenantId,
    storeId,
    mailboxId,
    now: new Date(),
    thresholdMs: 24 * 60 * 60 * 1000,
  });
  return json({ conversations: metrics.map((metric) => serializeOverdueResponseMetric(metric)) });
}

async function handleCreateLabel(request: NextRequest, tenantId: string, actorUserId: string) {
  const parsed = createLabelSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  const mailbox = await requireProvisionedMailbox(tenantId, parsed.data.storeId, parsed.data.mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or inactive", 403);

  const name = parsed.data.name;
  const normalizedName = normalizeGmailLabelName(name);
  const label = await prisma.gmailLabel.upsert({
    where: { mailboxId_normalizedName: { mailboxId: mailbox.id, normalizedName } },
    create: {
      mailboxId: mailbox.id,
      name,
      normalizedName,
      type: "USER",
      isMutable: true,
      state: "PENDING_CREATE",
    },
    update: { name, state: "PENDING_CREATE", lastErrorCode: null },
  });
  const operation = await createLabelOperation({
    mailboxId: mailbox.id,
    actorUserId,
    labelId: label.id,
    type: "CREATE",
    desiredPayload: { name },
    requestId: request.headers.get("Idempotency-Key") ?? `create:${name}`,
  });
  return json({ label, operation }, 202);
}

async function handleRenameLabel(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  labelId: string,
) {
  const parsed = renameLabelSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  const mailbox = await requireProvisionedMailbox(tenantId, parsed.data.storeId, parsed.data.mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or inactive", 403);
  const label = await prisma.gmailLabel.findFirst({
    where: { id: labelId, mailboxId: mailbox.id, type: "USER", isMutable: true },
  });
  if (!label) return errorJson("Label not found", 404);

  await prisma.gmailLabel.update({
    where: { id: label.id },
    data: { name: parsed.data.name, normalizedName: normalizeGmailLabelName(parsed.data.name), state: "PENDING_RENAME" },
  });
  const operation = await createLabelOperation({
    mailboxId: mailbox.id,
    actorUserId,
    labelId: label.id,
    type: "RENAME",
    desiredPayload: { newName: parsed.data.name, labelName: label.name },
    requestId: request.headers.get("Idempotency-Key") ?? `rename:${label.id}:${parsed.data.name}`,
  });
  return json({ operation }, 202);
}

async function handleDeleteLabel(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  labelId: string,
) {
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or inactive", 403);
  const label = await prisma.gmailLabel.findFirst({
    where: { id: labelId, mailboxId: mailbox.id, type: "USER", isMutable: true },
    select: {
      id: true,
      name: true,
      _count: { select: { conversations: true } },
    },
  });
  if (!label) return errorJson("Label not found", 404);

  const affectedConversationCount = label._count.conversations;
  await prisma.gmailLabel.update({ where: { id: label.id }, data: { state: "PENDING_DELETE" } });
  const operation = await createLabelOperation({
    mailboxId: mailbox.id,
    actorUserId,
    labelId: label.id,
    type: "DELETE",
    desiredPayload: { labelName: label.name, affectedConversationCount },
    requestId: request.headers.get("Idempotency-Key") ?? `delete:${label.id}`,
  });
  return json({ operation, affectedConversationCount }, 202);
}

async function handleUpdateLabelColor(
  request: NextRequest,
  tenantId: string,
  labelId: string,
) {
  const parsed = updateLabelColorSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  const mailbox = await requireProvisionedMailbox(tenantId, parsed.data.storeId, parsed.data.mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or inactive", 403);
  const label = await prisma.gmailLabel.findFirst({
    where: { id: labelId, mailboxId: mailbox.id, type: "USER" },
    select: { id: true },
  });
  if (!label) return errorJson("Label not found", 404);

  const updated = await prisma.gmailLabel.update({
    where: { id: label.id },
    data: {
      backgroundColor: parsed.data.backgroundColor,
      textColor: parsed.data.textColor,
    },
    select: {
      id: true,
      name: true,
      type: true,
      isMutable: true,
      state: true,
      backgroundColor: true,
      textColor: true,
    },
  });

  return json({
    label: {
      id: updated.id,
      name: updated.name,
      type: updated.type,
      mutable: updated.isMutable,
      state: updated.state,
      ...(updated.backgroundColor ? { backgroundColor: updated.backgroundColor } : {}),
      ...(updated.textColor ? { textColor: updated.textColor } : {}),
    },
  });
}

async function handleListMailboxes(request: NextRequest, tenantId: string) {
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const store = await requireStoreAccess(tenantId, storeId);
  if (!store) return errorJson("Store not found", 404);

  const mailboxes = await prisma.mailbox.findMany({
    where: { tenantId, storeId, isActive: true },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      syncStatus: true,
      rtQueueId: true,
    },
  });

  const unreadCounts = mailboxes.length > 0
    ? await prisma.mailboxConversation.groupBy({
        by: ["mailboxId"],
        where: {
          mailboxId: { in: mailboxes.map((mailbox) => mailbox.id) },
          isUnread: true,
          labels: {
            some: {
              label: {
                type: "INBOX",
                state: "ACTIVE",
              },
            },
          },
        },
        _count: { _all: true },
      })
    : [];
  const unreadCountByMailboxId = new Map(
    unreadCounts.map((row) => [row.mailboxId, row._count._all]),
  );

  return json({
    mailboxes: mailboxes.map((mailbox) => ({
      id: mailbox.id,
      name: mailbox.name,
      email: mailbox.email,
      active: mailbox.isActive,
      syncStatus: mailbox.syncStatus,
      provisioned: Boolean(mailbox.rtQueueId || mailbox.isActive),
      unreadCount: unreadCountByMailboxId.get(mailbox.id) ?? 0,
    })),
    storeId,
  });
}

async function handleListConversations(request: NextRequest, tenantId: string) {
  const url = request.nextUrl;
  const storeId = extractStoreId(url.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(url.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;

  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const status = url.searchParams.get("status") as AppStatus | null;
  const effectiveStatus =
    status && ["active", "pending", "closed"].includes(status) ? status : undefined;
  const labelId = url.searchParams.get("labelId");
  const selectedLabel = labelId ? mailbox.labels.find((label) => label.id === labelId) : undefined;
  if (labelId && !selectedLabel) return errorJson("Label not found", 404);
  const q = url.searchParams.get("q") ?? undefined;

  const currentPage = pageNumber(url.searchParams.get("page"));
  const currentPageSize = pageSize(url.searchParams.get("pageSize"));
  const where = mailboxConversationWhere({
    mailboxId: mailbox.id,
    status: effectiveStatus,
    labelId: selectedLabel?.id ?? null,
    q,
  });
  const [totalElements, conversationRows] = await Promise.all([
    prisma.mailboxConversation.count({ where }),
    prisma.mailboxConversation.findMany({
      where,
      include: {
        labels: { include: { label: true } },
        responseMetric: {
          select: {
            responseStartedAt: true,
            latestAdminReplyAt: true,
            latestAdminReplyActorUserId: true,
            responseDurationMs: true,
            currentCycle: {
              select: { id: true, customerMessageAt: true, state: true },
            },
          },
        },
        internalNotes: {
          orderBy: { createdAt: "desc" },
          select: { id: true, body: true, createdAt: true },
        },
      },
      orderBy: conversationListOrderBy(selectedLabel?.type),
      skip: (currentPage - 1) * currentPageSize,
      take: currentPageSize,
    }),
  ]);

  return json({
    conversations: conversationRows.map(normalizeMailboxConversationListRow),
    page: {
      size: currentPageSize,
      number: currentPage,
      totalElements,
      totalPages: Math.max(1, Math.ceil(totalElements / currentPageSize)),
    },
  });
}

async function handleGetConversation(
  request: NextRequest,
  tenantId: string,
  conversationToken: string,
) {
  const token = parseConversationToken(conversationToken);
  if (!token) return errorJson("Conversation not found", 404);
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const conversation = await prisma.mailboxConversation.findFirst({
    where: conversationWhere(mailbox.id, token),
    include: {
      labels: { include: { label: true } },
      responseMetric: {
        include: {
          currentCycle: {
            select: { id: true, customerMessageAt: true, state: true },
          },
        },
      },
    },
  });
  if (!conversation) return errorJson("Conversation not found", 404);
  let attachmentsByGmailMessageId = await conversationGmailAttachments({
    mailboxId: mailbox.id,
    conversationId: conversation.id,
    storeId,
  });
  const replyState = deriveConversationReplyState({
    lastCustomerMessageAt: conversation.lastCustomerMessageAt,
    latestAdminReplyAt: conversation.responseMetric?.latestAdminReplyAt ?? null,
  });
  if (conversation.rtTicketId == null) {
    const cachedThread = await cachedGmailThreadMessages(mailbox.id, conversation.id, conversation.articleCount);
    const cachedLinks = cachedThread.complete ? cachedThread.links : null;
    if (cachedLinks && cachedThread.needsRefresh) {
      enqueueGmailThreadRepairIfNeeded({
        mailboxId: mailbox.id,
        conversationId: conversation.id,
        gmailThreadId: conversation.gmailThreadId,
      });
    }
    if (cachedLinks) {
      const attachmentState = cachedThread.needsAttachmentRepair ? "REPAIRING" : "READY";
      await repairResponseMetricFromGmailThread({
        tenantId: mailbox.tenantId,
        storeId: mailbox.storeId,
        mailboxId: mailbox.id,
        mailboxEmail: mailbox.email,
        conversationId: conversation.id,
        messages: cachedLinks.map((link) => ({
          gmailMessageId: link.gmailMessageId,
          internalDate: link.gmailInternalDate ?? link.createdAt,
          direction: link.direction as "INBOUND" | "OUTBOUND",
          sourceLinkId: link.id,
        })),
      });
      const repairedResponseMetric = await prisma.mailboxResponseMetric.findUnique({
        where: { conversationId: conversation.id },
        include: {
          currentCycle: {
            select: { id: true, customerMessageAt: true, state: true },
          },
        },
      });
      const normalizedConversation = normalizeMailboxConversationListRow({
        ...conversation,
        responseMetric: repairedResponseMetric ?? conversation.responseMetric,
      });
      const id = `gmail:${conversation.id}`;
      const [internalNotes] = await Promise.all([
        prisma.mailboxInternalNote.findMany({
          where: { mailboxId: mailbox.id, conversationId: conversation.id },
          orderBy: { createdAt: "asc" },
          include: { actor: { select: { email: true } } },
        }),
      ]);
      const threads = [
        ...cachedLinks.map((link) => normalizeCachedGmailThreadMessage({
          link,
          conversationId: id,
          fallbackSubject: conversation.subject,
          attachmentsByGmailMessageId,
        })),
        ...internalNotes.map((note) => ({
          id: `note-${note.id}`,
          conversationId: id,
          subject: "Internal note",
          body: note.body,
          contentType: "text/plain",
          from: note.actor.email,
          to: mailbox.email,
          cc: "",
          type: "comment",
          sender: note.actor.email,
          internal: true,
          hidden: false,
          displayType: "internal" as const,
          attachments: [],
          createdAt: note.createdAt.toISOString(),
        })),
      ].sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime());

      return json({
        conversation: normalizedConversation,
        gmailThreadId: conversation.gmailThreadId,
        attachmentState,
        threads,
      });
    }
    let threadResult: GmailThreadFetchResult | null = null;
    try {
      threadResult = await fetchGmailThreadMessages({
        mailboxId: mailbox.id,
        email: mailbox.email,
        appPassword: await getDecryptedAppPassword(mailbox.id),
        gmailThreadId: conversation.gmailThreadId,
      }, { timeoutMs: GMAIL_DETAIL_TIMEOUT_MS });
    } catch (error) {
      console.warn("[MailboxProxy] Gmail detail fetch failed for incomplete cached thread", {
        conversationId: conversation.id,
        gmailThreadId: conversation.gmailThreadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return errorJson("Gmail thread fetch timed out", 504);
    }
    const internalNotes = await prisma.mailboxInternalNote.findMany({
      where: { mailboxId: mailbox.id, conversationId: conversation.id },
      orderBy: { createdAt: "asc" },
      include: { actor: { select: { email: true } } },
    });
    const liveMessages = threadResult?.messages ?? [];
    let attachmentState: "READY" | "REPAIRING" = "READY";
    if (liveMessages.length > 0) {
      try {
        await persistFetchedGmailThreadBodies({
          mailboxId: mailbox.id,
          conversationId: conversation.id,
          gmailThreadId: conversation.gmailThreadId,
          messages: liveMessages,
        });
      } catch (error) {
        console.warn("[MailboxProxy] Gmail thread cache repair failed", {
          conversationId: conversation.id,
          gmailThreadId: conversation.gmailThreadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        const attachmentSummary = await persistInboundGmailAttachments({
          tenantId: mailbox.tenantId,
          mailboxId: mailbox.id,
          messages: liveMessages,
        });
        if (attachmentSummary.failed > 0) attachmentState = "REPAIRING";
      } catch (error) {
        attachmentState = "REPAIRING";
        console.warn("[MailboxProxy] Gmail inbound attachment persistence failed", {
          conversationId: conversation.id,
          gmailThreadId: conversation.gmailThreadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      attachmentsByGmailMessageId = await conversationGmailAttachments({
        mailboxId: mailbox.id,
        conversationId: conversation.id,
        storeId,
      });
    }
    const displayMessages = liveMessages;
    const messageCount = displayMessages.length;
    const latestMessageAt = liveMessages.at(-1)?.internalDate;
    await repairResponseMetricFromGmailThread({
      tenantId: mailbox.tenantId,
      storeId: mailbox.storeId,
      mailboxId: mailbox.id,
      mailboxEmail: mailbox.email,
      conversationId: conversation.id,
      messages: liveMessages,
    });
    const repairedResponseMetric = await prisma.mailboxResponseMetric.findUnique({
      where: { conversationId: conversation.id },
      include: {
        currentCycle: {
          select: { id: true, customerMessageAt: true, state: true },
        },
      },
    });
    const normalizedConversation = normalizeMailboxConversationListRow({
      ...conversation,
      responseMetric: repairedResponseMetric ?? conversation.responseMetric,
    });
    if (
      liveMessages.length > 0
      && (
        messageCount !== conversation.articleCount
        || latestMessageAt?.getTime() !== conversation.lastActivityAt?.getTime()
        || !conversation.latestMessagePreview
      )
    ) {
      const latestMessage = liveMessages.at(-1);
      await prisma.mailboxConversation.update({
        where: { id: conversation.id },
        data: {
          articleCount: messageCount,
          ...(latestMessageAt ? { lastActivityAt: latestMessageAt } : {}),
          ...(latestMessage ? { latestMessagePreview: summarizeMessagePreview(latestMessage.body, latestMessage.contentType) } : {}),
        },
      });
    }
    const id = `gmail:${conversation.id}`;
    const threads = [
      ...liveMessages.map((message) => normalizeGmailThreadMessage({
        message,
        conversationId: id,
        fallbackSubject: conversation.subject,
        mailboxEmail: mailbox.email,
        attachmentsByGmailMessageId,
      })),
      ...internalNotes.map((note) => ({
        id: `note-${note.id}`,
        conversationId: id,
        subject: "Internal note",
        body: note.body,
        contentType: "text/plain",
        from: note.actor.email,
        to: mailbox.email,
        cc: "",
        type: "comment",
        sender: note.actor.email,
        internal: true,
        hidden: false,
        displayType: "internal" as const,
        attachments: [],
        createdAt: note.createdAt.toISOString(),
      })),
    ].sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime());

    return json({
      conversation: {
        ...normalizedConversation,
        articleCount: messageCount > 0 ? messageCount : conversation.articleCount,
        updatedAt: latestMessageAt?.toISOString() ?? normalizedConversation.updatedAt,
      },
      gmailThreadId: conversation.gmailThreadId,
      attachmentState,
      threads,
    });
  }
  const ticketId = conversation.rtTicketId;

  const [ticketResult, historyResult, attachmentResult] = await Promise.all([
    getTicket(ticketId),
    getTicketTransactions(ticketId),
    getTicketAttachmentDetails(ticketId),
  ]);
  if (!ticketResult.ok || !ticketResult.data || !historyResult.ok || !historyResult.data) {
    return errorJson("Mailbox upstream unavailable", 502);
  }
  const ticket = ticketResult.data;
  const ticketQueueId = Number(
    typeof ticket.Queue === "object"
      ? ticket.Queue?.id
      : ticket.Queue,
  );
  if (ticketQueueId !== mailbox.rtQueueId) return errorJson("Conversation not found", 404);

  const cachedThread = await cachedGmailThreadMessages(mailbox.id, conversation.id, conversation.articleCount);
  const cachedLinks = cachedThread.complete ? cachedThread.links : null;
  if (cachedLinks && cachedThread.needsRefresh) {
    enqueueGmailThreadRepairIfNeeded({
      mailboxId: mailbox.id,
      conversationId: conversation.id,
      gmailThreadId: conversation.gmailThreadId,
    });
  }
  const rtDisplayThreads = enrichThreadsForDisplay({
    threads: historyResult.data.items,
    attachments: attachmentResult.ok && attachmentResult.data ? attachmentResult.data : [],
    mailboxEmail: mailbox.email,
    customerEmail: conversation.senderEmail,
    fallbackSubject: ticket.Subject ?? null,
  });
  let threadResult: GmailThreadFetchResult | null = null;
  if (!cachedLinks) {
    try {
      threadResult = await fetchGmailThreadMessages({
        mailboxId: mailbox.id,
        email: mailbox.email,
        appPassword: await getDecryptedAppPassword(mailbox.id),
        gmailThreadId: conversation.gmailThreadId,
      }, { timeoutMs: GMAIL_DETAIL_TIMEOUT_MS });
    } catch (error) {
      console.warn("[MailboxProxy] Gmail detail fetch timed out; falling back to RT history", {
        conversationId: conversation.id,
        gmailThreadId: conversation.gmailThreadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const liveMessages = threadResult?.messages ?? [];
  let attachmentState: "READY" | "REPAIRING" = cachedThread.needsAttachmentRepair ? "REPAIRING" : "READY";
  if (liveMessages.length > 0) {
    try {
      await persistFetchedGmailThreadBodies({
        mailboxId: mailbox.id,
        conversationId: conversation.id,
        gmailThreadId: conversation.gmailThreadId,
        messages: liveMessages,
      });
    } catch (error) {
      console.warn("[MailboxProxy] Gmail thread cache repair failed", {
        conversationId: conversation.id,
        gmailThreadId: conversation.gmailThreadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      const attachmentSummary = await persistInboundGmailAttachments({
        tenantId: mailbox.tenantId,
        mailboxId: mailbox.id,
        messages: liveMessages,
      });
      if (attachmentSummary.failed > 0) attachmentState = "REPAIRING";
    } catch (error) {
      attachmentState = "REPAIRING";
      console.warn("[MailboxProxy] Gmail inbound attachment persistence failed", {
        conversationId: conversation.id,
        gmailThreadId: conversation.gmailThreadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    attachmentsByGmailMessageId = await conversationGmailAttachments({
      mailboxId: mailbox.id,
      conversationId: conversation.id,
      storeId,
    });
  }
  const gmailThreads = liveMessages.length > 0
    ? liveMessages.map((message) => normalizeGmailThreadMessage({
        message,
        conversationId: ticketId,
        fallbackSubject: ticket.Subject ?? conversation.subject,
        mailboxEmail: mailbox.email,
        attachmentsByGmailMessageId,
      }))
    : (cachedLinks ?? []).map((link) => normalizeCachedGmailThreadMessage({
        link,
        conversationId: ticketId,
        fallbackSubject: ticket.Subject ?? conversation.subject,
        attachmentsByGmailMessageId,
      }));
  const displayThreads = gmailThreads.length > 0 ? gmailThreads : rtDisplayThreads;
  const messageCount = gmailThreads.length;
  const latestMessageAt = liveMessages.at(-1)?.internalDate
    ?? cachedLinks?.at(-1)?.gmailInternalDate
    ?? cachedLinks?.at(-1)?.createdAt;
  await repairResponseMetricFromGmailThread({
    tenantId: mailbox.tenantId,
    storeId: mailbox.storeId,
    mailboxId: mailbox.id,
    mailboxEmail: mailbox.email,
    conversationId: conversation.id,
    messages: liveMessages.length > 0
      ? liveMessages
      : cachedLinks?.map((link) => ({
          gmailMessageId: link.gmailMessageId,
          internalDate: link.gmailInternalDate ?? link.createdAt,
          direction: link.direction as "INBOUND" | "OUTBOUND",
          sourceLinkId: link.id,
        })) ?? [],
  });
  if (
    messageCount > 0
    && (
      messageCount !== conversation.articleCount
      || latestMessageAt?.getTime() !== conversation.lastActivityAt?.getTime()
      || !conversation.latestMessagePreview
    )
  ) {
    const latestMessage = liveMessages.at(-1);
    await prisma.mailboxConversation.update({
      where: { id: conversation.id },
      data: {
        articleCount: messageCount,
        ...(latestMessageAt ? { lastActivityAt: latestMessageAt } : {}),
        ...(latestMessage ? { latestMessagePreview: summarizeMessagePreview(latestMessage.body, latestMessage.contentType) } : {}),
      },
    });
  }
  const internalNotes = await prisma.mailboxInternalNote.findMany({
    where: { mailboxId: mailbox.id, conversationId: conversation.id },
    orderBy: { createdAt: "asc" },
    include: { actor: { select: { email: true } } },
  });
  const internalThreads = internalNotes.map((note) => ({
    id: `note-${note.id}`,
    conversationId: ticketId,
    subject: "Internal note",
    body: note.body,
    contentType: "text/plain",
    from: note.actor.email,
    to: mailbox.email,
    cc: "",
    type: "comment",
    sender: note.actor.email,
    internal: true,
    hidden: false,
    displayType: "internal" as const,
    attachments: [],
    createdAt: note.createdAt.toISOString(),
  }));
  const mergedThreads = [...displayThreads, ...internalThreads].sort(
    (left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime(),
  );

  const firstExternalThread =
    displayThreads.find((thread) => !thread.hidden && (thread.from || thread.sender))
    ?? displayThreads.find((thread) => !thread.hidden)
    ?? displayThreads[0];
  const sender = parseEmailIdentity(firstExternalThread?.from || firstExternalThread?.sender);
  if (
    (sender.name && sender.name !== conversation.senderName)
    || (sender.email && sender.email !== conversation.senderEmail)
  ) {
    await prisma.mailboxConversation.update({
      where: { id: conversation.id },
      data: {
        senderName: sender.name || conversation.senderName,
        senderEmail: sender.email || conversation.senderEmail,
      },
    });
  }

  return json({
    conversation: {
      ...normalizeRtTicket(
        ticket,
        mailbox.id,
        mailbox.labels.map((label) => ({
          id: label.id,
          name: label.name,
          state: label.state,
        })),
      ),
      fromName: sender.name || conversation.senderName || undefined,
      fromEmail: sender.email || conversation.senderEmail || undefined,
      articleCount: messageCount > 0 ? messageCount : conversation.articleCount,
      replyState: replyState
        ? { kind: replyState.kind, repliedAt: replyState.repliedAt.toISOString() }
        : null,
      unread: conversation.isUnread,
      updatedAt: latestMessageAt?.toISOString() ?? conversation.lastActivityAt?.toISOString() ?? conversation.updatedAt.toISOString(),
    },
    gmailThreadId: conversation.gmailThreadId,
    attachmentState,
    threads: mergedThreads,
  });
}

const INLINE_INBOUND_ATTACHMENT_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

function attachmentHeaderFilename(filename: string): string {
  const normalized = filename
    .normalize("NFKC")
    .replace(/[\r\n"\\]+/g, "_")
    .replace(/[^\x20-\x7E]+/g, "_")
    .trim();
  return normalized || "attachment";
}

async function handleGetInboundAttachment(
  request: NextRequest,
  tenantId: string,
  attachmentId: string,
) {
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const result = await loadInboundAttachmentForMailbox({
    mailboxId: mailbox.id,
    attachmentId,
  });
  if (!result.ok) return errorJson("Attachment not found", 404);

  const contentType = result.attachment.contentType || "application/octet-stream";
  const disposition = INLINE_INBOUND_ATTACHMENT_TYPES.has(contentType) ? "inline" : "attachment";
  const filename = attachmentHeaderFilename(result.attachment.filename);
  return new NextResponse(new Uint8Array(result.bytes), {
    status: 200,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Disposition": `${disposition}; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(result.attachment.filename)}`,
      "Content-Length": String(result.attachment.byteSize),
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handleCreateInternalNote(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const token = parseConversationToken(conversationToken);
  if (!token) return errorJson("Conversation not found", 404);
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const parsed = internalNoteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const conversation = await prisma.mailboxConversation.findFirst({
    where: conversationWhere(mailbox.id, token),
  });
  if (!conversation) return errorJson("Conversation not found", 404);

  const note = await prisma.mailboxInternalNote.create({
    data: {
      mailboxId: mailbox.id,
      conversationId: conversation.id,
      actorUserId,
      body: parsed.data.text,
    },
    include: { actor: { select: { email: true } } },
  });

  const publicConversationId = conversation.rtTicketId ?? `gmail:${conversation.id}`;
  await logAudit({
    actorUserId,
    tenantId,
    action: "mailbox.internal_note",
    resourceType: conversation.rtTicketId != null ? "rt_ticket" : "mailbox_conversation",
    resourceId: String(conversation.rtTicketId ?? conversation.id),
    metadata: { mailboxId: mailbox.id, storeId },
  });

  return json({
    note: {
      id: `note-${note.id}`,
      conversationId: publicConversationId,
      subject: "Internal note",
      body: note.body,
      contentType: "text/plain",
      from: note.actor.email,
      to: mailbox.email,
      cc: "",
      type: "comment",
      sender: note.actor.email,
      internal: true,
      hidden: false,
      displayType: "internal",
      attachments: [],
      createdAt: note.createdAt.toISOString(),
    },
  }, 201);
}

async function handleUploadComposerAttachment(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const token = parseConversationToken(conversationToken);
  if (!token) return errorJson("Conversation not found", 404);
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const conversation = await prisma.mailboxConversation.findFirst({
    where: conversationWhere(mailbox.id, token),
  });
  if (!conversation) return errorJson("Conversation not found", 404);

  const form = await request.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return errorJson("file is required", 422);
  if (file.size <= 0) return errorJson("file is empty", 422);
  if (file.size > 15 * 1024 * 1024) return errorJson("Attachment must be 15MB or smaller", 413);

  const attachment = await prisma.mailboxComposerAttachment.create({
    data: {
      mailboxId: mailbox.id,
      conversationId: conversation.id,
      uploadedById: actorUserId,
      filename: safeAttachmentFilename(file.name || "attachment"),
      contentType: file.type || "application/octet-stream",
      byteSize: file.size,
      storagePath: "pending",
    },
  });
  const storagePath = composerAttachmentStoragePath({
    tenantId,
    mailboxId: mailbox.id,
    conversationId: conversation.id,
    attachmentId: attachment.id,
    filename: attachment.filename,
  });
  await getStorage().putBuffer(storagePath, Buffer.from(await file.arrayBuffer()), attachment.contentType);
  const saved = await prisma.mailboxComposerAttachment.update({
    where: { id: attachment.id },
    data: { storagePath },
  });

  return json({
    attachment: {
      id: saved.id,
      filename: saved.filename,
      contentType: saved.contentType,
      byteSize: saved.byteSize,
      url: getStorage().getPublicUrl(saved.storagePath),
    },
  }, 201);
}

function parseComposeMessageForm(form: FormData) {
  const stringValues = (name: string) =>
    form.getAll(name).filter((value): value is string => typeof value === "string");
  const stringValue = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  return composeMessageSchema.safeParse({
    to: stringValues("to"),
    cc: stringValues("cc"),
    bcc: stringValues("bcc"),
    subject: stringValue("subject"),
    text: stringValue("text"),
    ...(stringValue("html") ? { html: stringValue("html") } : {}),
  });
}

async function handleComposeMessage(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
) {
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) {
    return errorJson("Forbidden — mailbox not found or not provisioned", 403);
  }

  const form = await request.formData().catch(() => null);
  if (!form) return errorJson("Invalid message form", 400);
  const parsed = parseComposeMessageForm(form);
  if (!parsed.success) {
    return json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  let preparedMessage: PreparedReplyContent;
  try {
    preparedMessage = prepareReplyContent({ text: parsed.data.text, html: parsed.data.html });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "reply_content_empty" || code === "reply_content_too_large") {
      return json({
        error: "Validation failed",
        details: { fieldErrors: { html: [code] } },
      }, 400);
    }
    throw error;
  }

  const files = form
    .getAll("attachments")
    .filter((value): value is File => value instanceof File);
  if (files.length > COMPOSE_MAX_ATTACHMENTS) {
    return errorJson(`Attach up to ${COMPOSE_MAX_ATTACHMENTS} files`, 422);
  }
  const fileError = composeAttachmentError(files);
  if (fileError) return errorJson(fileError, 422);

  const requestedIdempotencyKey = request.headers.get("Idempotency-Key")?.trim();
  const idempotencyKey = requestedIdempotencyKey
    && /^[A-Za-z0-9_-]{1,128}$/.test(requestedIdempotencyKey)
    ? requestedIdempotencyKey
    : randomUUID();
  const composeJobId = `compose-${mailbox.id}-${idempotencyKey}`;
  const existingJob = await getMailboxReplyQueue().getJob(composeJobId);
  if (existingJob) {
    const existingPayload = existingJob.data as MailboxComposeJobPayload;
    if (
      existingJob.name !== "send-mailbox-message"
      || existingPayload.tenantId !== tenantId
      || existingPayload.mailboxId !== mailbox.id
      || existingPayload.storeId !== storeId
    ) {
      return errorJson("Unable to queue message", 409);
    }
    return json({ ok: true, queued: true, status: "QUEUED", jobId: existingJob.id }, 202);
  }
  const storedAttachments: MailboxComposeJobPayload["attachments"] = [];
  const storage = getStorage();
  try {
    for (const file of files) {
      const filename = safeAttachmentFilename(file.name || "attachment");
      const storagePath = composeMessageAttachmentStoragePath({
        tenantId,
        mailboxId: mailbox.id,
        idempotencyKey,
        attachmentId: randomUUID(),
        filename,
      });
      await storage.putBuffer(
        storagePath,
        Buffer.from(await file.arrayBuffer()),
        file.type || "application/octet-stream",
      );
      storedAttachments.push({
        filename,
        contentType: file.type || "application/octet-stream",
        byteSize: file.size,
        storagePath,
      });
    }

    const payload: MailboxComposeJobPayload = {
      tenantId,
      actorUserId,
      storeId,
      mailboxId: mailbox.id,
      idempotencyKey,
      to: parsed.data.to,
      cc: parsed.data.cc,
      bcc: parsed.data.bcc,
      subject: parsed.data.subject,
      text: preparedMessage.text,
      ...(preparedMessage.html ? { html: preparedMessage.html } : {}),
      attachments: storedAttachments,
    };
    const job = await enqueueMailboxCompose(payload);
    if (!job.id) throw new Error("compose_job_missing_id");
    return json({ ok: true, queued: true, status: "QUEUED", jobId: job.id }, 202);
  } catch (error) {
    await Promise.allSettled(
      storedAttachments.map((attachment) => storage.delete(attachment.storagePath)),
    );
    console.error("[MailboxProxy] compose enqueue failed", {
      mailboxId: mailbox.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return errorJson("Unable to queue message", 503);
  }
}

async function handleComposeJobStatus(
  request: NextRequest,
  tenantId: string,
  jobId: string,
) {
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) {
    return errorJson("Forbidden — mailbox not found or not provisioned", 403);
  }

  const job = await getMailboxReplyQueue().getJob(jobId);
  if (!job || job.name !== "send-mailbox-message") {
    return errorJson("Message job not found", 404);
  }
  const payload = job.data as MailboxComposeJobPayload;
  if (
    payload.tenantId !== tenantId
    || payload.mailboxId !== mailbox.id
    || payload.storeId !== storeId
  ) {
    return errorJson("Message job not found", 404);
  }

  const result = job.returnvalue as MailboxReplyJobResult | undefined;
  const state = await job.getState();
  let confirmationResult: MailboxReplyJobResult | undefined;
  let confirmationProgress: unknown;
  let confirmationStatus: MailboxReplyConfirmationStatus | undefined;
  let errorMessage: string | undefined;
  let status: MailboxReplyDeliveryStatus;
  if (result?.status === "ACCEPTED") {
    const confirmationJobId = result.confirmationJobId ?? `compose-confirm-${jobId}`;
    const confirmationJob = await getMailboxReplyConfirmationQueue().getJob(confirmationJobId);
    if (!confirmationJob) {
      const mapped = deriveMailboxReplyStatus({
        sendJobState: state as MailboxReplyQueueState,
        sendResult: { status: result.status },
      });
      status = mapped.status;
      confirmationStatus = mapped.confirmationStatus;
      errorMessage = mapped.confirmationErrorMessage;
    } else {
      const confirmationPayload = confirmationJob.data as MailboxComposeConfirmationJobPayload;
      if (
        confirmationJob.name !== "confirm-mailbox-message"
        || confirmationPayload.tenantId !== tenantId
        || confirmationPayload.mailboxId !== mailbox.id
        || confirmationPayload.storeId !== storeId
      ) {
        return errorJson("Message job not found", 404);
      }
      confirmationResult = confirmationJob.returnvalue as MailboxReplyJobResult | undefined;
      confirmationProgress = confirmationJob.progress;
      const confirmationState = await confirmationJob.getState();
      const mapped = deriveMailboxReplyStatus({
        sendJobState: state as MailboxReplyQueueState,
        sendResult: { status: result.status },
        confirmationJob: {
          state: confirmationState as MailboxReplyQueueState,
          result: confirmationResult
            ? { status: confirmationResult.status === "SENT" ? "SENT" : "UNKNOWN" }
            : undefined,
        },
      });
      status = mapped.status;
      confirmationStatus = mapped.confirmationStatus;
      errorMessage = mapped.confirmationErrorMessage
        ?? (confirmationState === "failed" ? confirmationJob.failedReason : undefined);
    }
  } else {
    const mapped = deriveMailboxReplyStatus({
      sendJobState: state as MailboxReplyQueueState,
      sendResult: result ? { status: result.status, errorMessage: result.errorMessage } : undefined,
    });
    status = mapped.status;
    confirmationStatus = mapped.confirmationStatus;
    errorMessage = result?.errorMessage
      ?? (state === "failed" ? job.failedReason : undefined)
      ?? mapped.confirmationErrorMessage;
  }
  return json({
    ok: true,
    jobId,
    status,
    ...(confirmationStatus ? { confirmationStatus } : {}),
    progress: confirmationProgress ?? job.progress,
    ...((confirmationResult?.gmailMessageId ?? result?.gmailMessageId)
      ? { gmailMessageId: confirmationResult?.gmailMessageId ?? result?.gmailMessageId }
      : {}),
    ...((confirmationResult?.rfcMessageId ?? result?.rfcMessageId)
      ? { rfcMessageId: confirmationResult?.rfcMessageId ?? result?.rfcMessageId }
      : {}),
    ...((confirmationResult?.errorCode ?? result?.errorCode)
      ? { errorCode: confirmationResult?.errorCode ?? result?.errorCode }
      : {}),
    ...(errorMessage ? { errorMessage } : {}),
  });
}

async function handleReply(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const token = parseConversationToken(conversationToken);
  if (!token) return errorJson("Conversation not found", 404);
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const parsed = replySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  let preparedReply: PreparedReplyContent;
  try {
    preparedReply = prepareReplyContent({ text: parsed.data.text, html: parsed.data.html });
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "reply_content_empty" || code === "reply_content_too_large") {
      return json({
        error: "Validation failed",
        details: { fieldErrors: { html: [code] } },
      }, 400);
    }
    throw error;
  }

  const conversation = await prisma.mailboxConversation.findFirst({
    where: conversationWhere(mailbox.id, token),
    select: { id: true },
  });
  if (!conversation) return errorJson("Conversation not found", 404);

  const attachmentIds = parsed.data.attachmentIds ?? [];
  const composerAttachments = attachmentIds.length
    ? await prisma.mailboxComposerAttachment.findMany({
        where: {
          id: { in: attachmentIds },
          mailboxId: mailbox.id,
          conversationId: conversation.id,
          uploadedById: actorUserId,
          state: "READY",
        },
        select: { id: true },
      })
    : [];
  if (attachmentIds.length !== composerAttachments.length) {
    return errorJson("One or more attachments are not available", 422);
  }

  const requestedIdempotencyKey = request.headers.get("Idempotency-Key")?.trim();
  const idempotencyKey = requestedIdempotencyKey && /^[A-Za-z0-9_-]{1,128}$/.test(requestedIdempotencyKey)
    ? requestedIdempotencyKey
    : randomUUID();
  const payload: MailboxReplyJobPayload = {
    tenantId,
    actorUserId,
    storeId,
    mailboxId: mailbox.id,
    conversationToken,
    idempotencyKey,
    text: preparedReply.text,
    ...(preparedReply.html ? { html: preparedReply.html } : {}),
    attachmentIds,
  };
  try {
    const job = await enqueueMailboxReply(payload);
    if (!job.id) return errorJson("Unable to queue reply", 503);
    return json({ ok: true, queued: true, status: "QUEUED", jobId: job.id }, 202);
  } catch (error) {
    console.error("[MailboxProxy] reply enqueue failed", {
      mailboxId: mailbox.id,
      conversationToken,
      error: error instanceof Error ? error.message : String(error),
    });
    return errorJson("Unable to queue reply", 503);
  }
}

async function handleReplyJobStatus(
  request: NextRequest,
  tenantId: string,
  conversationToken: string,
  jobId: string,
) {
  const token = parseConversationToken(conversationToken);
  if (!token) return errorJson("Conversation not found", 404);
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const job = await getMailboxReplyQueue().getJob(jobId);
  if (!job) return errorJson("Reply job not found", 404);
  const payload = job.data as MailboxReplyJobPayload;
  if (
    payload.tenantId !== tenantId
    || payload.mailboxId !== mailbox.id
    || payload.storeId !== storeId
    || payload.conversationToken !== conversationToken
  ) {
    return errorJson("Reply job not found", 404);
  }

  const result = job.returnvalue as MailboxReplyJobResult | undefined;
  const state = await job.getState();
  let confirmationResult: MailboxReplyJobResult | undefined;
  let confirmationProgress: unknown;
  let confirmationErrorMessage: string | undefined;
  let confirmationStatus: MailboxReplyConfirmationStatus | undefined;
  let status: MailboxReplyDeliveryStatus;
  if (result?.status === "ACCEPTED") {
    const confirmationJobId = result.confirmationJobId ?? `reply-confirm-${jobId}`;
    const confirmationJob = await getMailboxReplyConfirmationQueue().getJob(confirmationJobId);
    if (!confirmationJob) {
      const mapped = deriveMailboxReplyStatus({
        sendJobState: state as MailboxReplyQueueState,
        sendResult: { status: result.status },
      });
      status = mapped.status;
      confirmationStatus = mapped.confirmationStatus;
      confirmationErrorMessage = mapped.confirmationErrorMessage;
    } else {
      const confirmationPayload = confirmationJob.data as MailboxReplyConfirmationJobPayload;
      if (
        confirmationPayload.tenantId !== tenantId
        || confirmationPayload.mailboxId !== mailbox.id
        || confirmationPayload.storeId !== storeId
      ) {
        return errorJson("Reply job not found", 404);
      }
      confirmationResult = confirmationJob.returnvalue as MailboxReplyJobResult | undefined;
      confirmationProgress = confirmationJob.progress;
      const confirmationState = await confirmationJob.getState();
      const mapped = deriveMailboxReplyStatus({
        sendJobState: state as MailboxReplyQueueState,
        sendResult: { status: result.status },
        confirmationJob: {
          state: confirmationState as MailboxReplyQueueState,
          result: confirmationResult
            ? { status: confirmationResult.status === "SENT" ? "SENT" : "UNKNOWN" }
            : undefined,
        },
      });
      status = mapped.status;
      confirmationStatus = mapped.confirmationStatus;
      confirmationErrorMessage = mapped.confirmationErrorMessage
        ?? (confirmationState === "failed" ? confirmationJob.failedReason : undefined);
    }
  } else {
    const mapped = deriveMailboxReplyStatus({
      sendJobState: state as MailboxReplyQueueState,
      sendResult: result ? { status: result.status, errorMessage: result.errorMessage } : undefined,
    });
    status = mapped.status;
    confirmationStatus = mapped.confirmationStatus;
    confirmationErrorMessage = mapped.confirmationErrorMessage;
    if (status !== "SENT") {
      confirmationErrorMessage = result?.errorMessage
        ?? (state === "failed" ? job.failedReason : undefined)
        ?? confirmationErrorMessage;
    }
  }
  return json({
    ok: true,
    jobId,
    status,
    ...(confirmationStatus ? { confirmationStatus } : {}),
    progress: confirmationProgress ?? job.progress,
    ...((confirmationResult?.gmailMessageId ?? result?.gmailMessageId)
      ? { gmailMessageId: confirmationResult?.gmailMessageId ?? result?.gmailMessageId }
      : {}),
    ...((confirmationResult?.rfcMessageId ?? result?.rfcMessageId)
      ? { rfcMessageId: confirmationResult?.rfcMessageId ?? result?.rfcMessageId }
      : {}),
    ...((confirmationResult?.errorCode ?? result?.errorCode)
      ? { errorCode: confirmationResult?.errorCode ?? result?.errorCode }
      : {}),
    ...((confirmationErrorMessage ?? result?.errorMessage)
      ? { errorMessage: confirmationErrorMessage ?? result?.errorMessage }
      : {}),
    ...(state === "failed" && job.failedReason ? { errorMessage: job.failedReason } : {}),
  });
}

async function handleMarkConversationRead(
  request: NextRequest,
  tenantId: string,
  conversationToken: string,
) {
  const resolved = await resolveGmailConversation(request, tenantId, conversationToken);
  if (resolved instanceof NextResponse) return resolved;
  const { mailbox, conversation } = resolved;

  try {
    const job = await enqueueGmailThreadAction({
      mailboxId: mailbox.id,
      conversationId: conversation.id,
      gmailThreadId: conversation.gmailThreadId,
      action: "MARK_READ",
    });

    await prisma.mailboxConversation.updateMany({
      where: { id: conversation.id },
      data: { isUnread: false },
    });
    return json({ ok: true, queued: true, jobId: job.id }, 202);
  } catch (error) {
    console.error("[MailboxProxy] markThreadRead failed", {
      mailboxId: mailbox.id,
      ticketId: conversation.rtTicketId,
      gmailThreadId: conversation.gmailThreadId,
      error,
    });
    return errorJson(error instanceof Error ? error.message : "mark_thread_read_failed", 502);
  }
}

async function handleMarkConversationUnread(
  request: NextRequest,
  tenantId: string,
  conversationToken: string,
) {
  const resolved = await resolveGmailConversation(request, tenantId, conversationToken);
  if (resolved instanceof NextResponse) return resolved;
  const { mailbox, conversation } = resolved;

  try {
    const job = await enqueueGmailThreadAction({
      mailboxId: mailbox.id,
      conversationId: conversation.id,
      gmailThreadId: conversation.gmailThreadId,
      action: "MARK_UNREAD",
    });

    await prisma.mailboxConversation.update({
      where: { id: conversation.id },
      data: { isUnread: true },
    });
    return json({ ok: true, queued: true, jobId: job.id }, 202);
  } catch (error) {
    console.error("[MailboxProxy] markThreadUnread failed", {
      mailboxId: mailbox.id,
      ticketId: conversation.rtTicketId,
      gmailThreadId: conversation.gmailThreadId,
      error,
    });
    return errorJson(error instanceof Error ? error.message : "mark_thread_unread_failed", 502);
  }
}

async function handleReportConversationSpam(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const resolved = await resolveGmailConversation(request, tenantId, conversationToken);
  if (resolved instanceof NextResponse) return resolved;
  const { storeId, mailbox, conversation } = resolved;

  const job = await enqueueGmailThreadAction({
    mailboxId: mailbox.id,
    conversationId: conversation.id,
    gmailThreadId: conversation.gmailThreadId,
    action: "REPORT_SPAM",
  });

  await prisma.$transaction(async (tx) => {
    const inboxLabels = await tx.gmailLabel.findMany({
      where: {
        mailboxId: mailbox.id,
        type: "INBOX",
      },
      select: { id: true },
    });

    if (inboxLabels.length > 0) {
      await tx.conversationLabel.deleteMany({
        where: {
          conversationId: conversation.id,
          labelId: { in: inboxLabels.map((label) => label.id) },
        },
      });
    }

    await tx.mailboxConversation.update({
      where: { id: conversation.id },
      data: { isUnread: false },
    });
  });

  await logAudit({
    actorUserId,
    tenantId,
    action: "mailbox.report_spam",
    resourceType: "rt_ticket",
    resourceId: String(conversation.rtTicketId ?? conversation.id),
    metadata: { mailboxId: mailbox.id, storeId },
  });

  return json({ ok: true, queued: true, jobId: job.id }, 202);
}

async function handleArchiveConversation(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const resolved = await resolveGmailConversation(request, tenantId, conversationToken);
  if (resolved instanceof NextResponse) return resolved;
  const { storeId, mailbox, conversation } = resolved;

  const operation = await createArchiveOperation({
    mailboxId: mailbox.id,
    actorUserId,
    conversationId: conversation.id,
    gmailThreadId: conversation.gmailThreadId,
    lastActivityAt: conversation.lastActivityAt,
  });

  await logAudit({
    actorUserId,
    tenantId,
    action: "mailbox.archive",
    resourceType: "rt_ticket",
    resourceId: String(conversation.rtTicketId ?? conversation.id),
    metadata: {
      mailboxId: mailbox.id,
      storeId,
      gmailThreadId: conversation.gmailThreadId,
      operationId: operation.id,
      action: "archive",
    },
  });

  return json({
    ok: true,
    queued: true,
    state: operation.state,
    action: "archive",
    conversationId: conversation.id,
    operationId: operation.id,
  }, 202);
}

async function handleUnarchiveConversation(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const resolved = await resolveGmailConversation(request, tenantId, conversationToken);
  if (resolved instanceof NextResponse) return resolved;
  const { storeId, mailbox, conversation } = resolved;

  const job = await enqueueGmailThreadAction({
    mailboxId: mailbox.id,
    conversationId: conversation.id,
    gmailThreadId: conversation.gmailThreadId,
    action: "UNARCHIVE",
  });

  await prisma.$transaction(async (tx) => {
    const inboxLabel = await tx.gmailLabel.findFirst({
      where: { mailboxId: mailbox.id, type: "INBOX", state: "ACTIVE" },
      select: { id: true },
    });
    if (inboxLabel) {
      await tx.conversationLabel.upsert({
        where: {
          conversationId_labelId: {
            conversationId: conversation.id,
            labelId: inboxLabel.id,
          },
        },
        create: { conversationId: conversation.id, labelId: inboxLabel.id },
        update: {},
      });
    }
  });

  await logAudit({
    actorUserId,
    tenantId,
    action: "mailbox.unarchive",
    resourceType: "rt_ticket",
    resourceId: String(conversation.rtTicketId ?? conversation.id),
    metadata: { mailboxId: mailbox.id, storeId, gmailThreadId: conversation.gmailThreadId },
  });

  return json({ ok: true, queued: true, jobId: job.id }, 202);
}

async function handleStarConversation(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
  starred: boolean,
) {
  const resolved = await resolveGmailConversation(request, tenantId, conversationToken);
  if (resolved instanceof NextResponse) return resolved;
  const { storeId, mailbox, conversation } = resolved;

  const job = await enqueueGmailThreadAction({
    mailboxId: mailbox.id,
    conversationId: conversation.id,
    gmailThreadId: conversation.gmailThreadId,
    action: starred ? "STAR" : "UNSTAR",
  });

  await prisma.$transaction(async (tx) => {
    let starredLabel = await tx.gmailLabel.findFirst({
      where: { mailboxId: mailbox.id, type: "STARRED" },
      select: { id: true },
    });
    if (!starredLabel && starred) {
      starredLabel = await tx.gmailLabel.create({
        data: {
          mailboxId: mailbox.id,
          name: "STARRED",
          normalizedName: "starred",
          type: "STARRED",
          isMutable: false,
          state: "ACTIVE",
        },
        select: { id: true },
      });
    }
    if (!starredLabel) return;

    if (starred) {
      await tx.conversationLabel.upsert({
        where: {
          conversationId_labelId: {
            conversationId: conversation.id,
            labelId: starredLabel.id,
          },
        },
        create: { conversationId: conversation.id, labelId: starredLabel.id },
        update: {},
      });
    } else {
      await tx.conversationLabel.deleteMany({
        where: {
          conversationId: conversation.id,
          labelId: starredLabel.id,
        },
      });
    }
  });

  await logAudit({
    actorUserId,
    tenantId,
    action: starred ? "mailbox.star" : "mailbox.unstar",
    resourceType: "rt_ticket",
    resourceId: String(conversation.rtTicketId ?? conversation.id),
    metadata: { mailboxId: mailbox.id, storeId, gmailThreadId: conversation.gmailThreadId },
  });

  return json({ ok: true, queued: true, starred, jobId: job.id }, 202);
}

async function handleDeleteConversation(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const resolved = await resolveGmailConversation(request, tenantId, conversationToken);
  if (resolved instanceof NextResponse) return resolved;
  const { storeId, mailbox, conversation } = resolved;

  const job = await enqueueGmailThreadAction({
    mailboxId: mailbox.id,
    conversationId: conversation.id,
    gmailThreadId: conversation.gmailThreadId,
    action: "MOVE_TO_TRASH",
  });

  await prisma.$transaction(async (tx) => {
    const sourceLabels = await tx.gmailLabel.findMany({
      where: {
        mailboxId: mailbox.id,
        OR: [
          { type: "INBOX" },
          { name: { in: ["SPAM", "\\Spam", "[Gmail]/Spam"] } },
        ],
      },
      select: { id: true },
    });

    if (sourceLabels.length > 0) {
      await tx.conversationLabel.deleteMany({
        where: {
          conversationId: conversation.id,
          labelId: { in: sourceLabels.map((label) => label.id) },
        },
      });
    }

    await tx.mailboxConversation.update({
      where: { id: conversation.id },
      data: { isUnread: false },
    });
  });

  await logAudit({
    actorUserId,
    tenantId,
    action: "mailbox.delete",
    resourceType: "rt_ticket",
    resourceId: String(conversation.rtTicketId ?? conversation.id),
    metadata: {
      mailboxId: mailbox.id,
      storeId,
      gmailThreadId: conversation.gmailThreadId,
      action: "move_to_trash",
    },
  });

  return json({ ok: true, queued: true, jobId: job.id }, 202);
}

async function handleSkipSender(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const resolved = await resolveGmailConversation(request, tenantId, conversationToken);
  if (resolved instanceof NextResponse) return resolved;
  const { storeId, mailbox, conversation } = resolved;
  const senderEmail = conversation.senderEmail?.trim().toLowerCase();
  if (!senderEmail || !senderEmail.includes("@")) return errorJson("Conversation sender email is missing", 422);
  if (senderEmail === mailbox.email.trim().toLowerCase()) return errorJson("Cannot skip the mailbox sender", 422);

  const job = await enqueueGmailThreadAction({
    mailboxId: mailbox.id,
    conversationId: conversation.id,
    gmailThreadId: conversation.gmailThreadId,
    action: "REPORT_SPAM",
  });

  await prisma.$transaction(async (tx) => {
    await tx.mailboxSkippedSender.upsert({
      where: {
        mailboxId_senderEmail: {
          mailboxId: mailbox.id,
          senderEmail,
        },
      },
      create: {
        mailboxId: mailbox.id,
        senderEmail,
        createdById: actorUserId,
      },
      update: {},
    });

    const inboxLabels = await tx.gmailLabel.findMany({
      where: { mailboxId: mailbox.id, type: "INBOX" },
      select: { id: true },
    });

    if (inboxLabels.length > 0) {
      await tx.conversationLabel.deleteMany({
        where: {
          conversationId: conversation.id,
          labelId: { in: inboxLabels.map((label) => label.id) },
        },
      });
    }

    await tx.mailboxConversation.update({
      where: { id: conversation.id },
      data: { isUnread: false },
    });
  });

  await logAudit({
    actorUserId,
    tenantId,
    action: "mailbox.skip_sender",
    resourceType: "rt_ticket",
    resourceId: String(conversation.rtTicketId ?? conversation.id),
    metadata: {
      mailboxId: mailbox.id,
      storeId,
      senderEmail,
    },
  });

  return json({ ok: true, queued: true, jobId: job.id, senderEmail }, 202);
}

async function handleStatusUpdate(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  ticketId: number,
) {
  const storeId = extractStoreId(request.nextUrl.searchParams);
  if (storeId instanceof NextResponse) return storeId;
  const mailboxId = extractMailboxId(request.nextUrl.searchParams);
  if (mailboxId instanceof NextResponse) return mailboxId;
  const mailbox = await requireProvisionedMailbox(tenantId, storeId, mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or not provisioned", 403);

  const parsed = statusSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const conversation = await prisma.mailboxConversation.findFirst({
    where: { mailboxId: mailbox.id, rtTicketId: ticketId },
  });
  if (!conversation) return errorJson("Conversation not found", 404);

  const result = await updateTicketStatus(ticketId, parsed.data.status);
  if (!result.ok) return errorJson("Mailbox upstream unavailable", 502);

  await prisma.mailboxConversation.update({
    where: { id: conversation.id },
    data: {
      status: parsed.data.status,
      rtStatus: parsed.data.status,
      rtLastUpdatedAt: new Date(),
    },
  });

  await logAudit({
    actorUserId,
    tenantId,
    action: "mailbox.status_update",
    resourceType: "rt_ticket",
    resourceId: String(ticketId),
    metadata: { mailboxId: mailbox.id, storeId, status: parsed.data.status },
  });

  return json({ ok: true });
}

async function handleReplaceConversationLabels(
  request: NextRequest,
  tenantId: string,
  actorUserId: string,
  conversationToken: string,
) {
  const body = await request.json().catch(() => null);
  const parsed = replaceConversationLabelsSchema.safeParse(body);
  if (!parsed.success) {
    return json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const token = parseConversationToken(conversationToken);
  if (!token) return errorJson("Conversation not found", 404);

  const mailbox = await requireProvisionedMailbox(tenantId, parsed.data.storeId, parsed.data.mailboxId);
  if (!mailbox) return errorJson("Forbidden — mailbox not found or inactive", 403);
  const conversation = await prisma.mailboxConversation.findFirst({
    where: conversationWhere(mailbox.id, token),
    include: { labels: true },
  });
  if (!conversation) return errorJson("Conversation not found", 404);

  const requested = await prisma.gmailLabel.findMany({
    where: {
      mailboxId: mailbox.id,
      id: { in: parsed.data.labelIds },
      state: "ACTIVE",
      type: "USER",
    },
  });
  if (requested.length !== new Set(parsed.data.labelIds).size) {
    return errorJson("One or more labels do not belong to this mailbox", 422);
  }

  const currentIds = new Set(conversation.labels.map((join) => join.labelId));
  const desiredIds = new Set(requested.map((label) => label.id));
  const operations = [];

  const labelsToAssign = requested.filter((label) => !currentIds.has(label.id));
  const labelsToUnassign = [...currentIds]
    .filter((labelId) => !desiredIds.has(labelId))
    .map((labelId) => mailbox.labels.find((candidate) => candidate.id === labelId))
    .filter((label): label is NonNullable<typeof label> => Boolean(label && label.type === "USER"));

  // Persist label assignments immediately in PostgreSQL so sidebar counts and
  // subsequent refreshes never drop newly assigned labels while Gmail syncs.
  if (labelsToAssign.length > 0 || labelsToUnassign.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const label of labelsToAssign) {
        await tx.conversationLabel.upsert({
          where: {
            conversationId_labelId: {
              conversationId: conversation.id,
              labelId: label.id,
            },
          },
          create: { conversationId: conversation.id, labelId: label.id },
          update: {},
        });
      }
      if (labelsToUnassign.length > 0) {
        await tx.conversationLabel.deleteMany({
          where: {
            conversationId: conversation.id,
            labelId: { in: labelsToUnassign.map((label) => label.id) },
          },
        });
      }
    });
  }

  for (const label of labelsToAssign) {
    operations.push(await createLabelOperation({
      mailboxId: mailbox.id,
      actorUserId,
      conversationId: conversation.id,
      labelId: label.id,
      type: "ASSIGN",
      desiredPayload: {
        labelName: label.name,
        labelIds: parsed.data.labelIds,
        gmailThreadId: conversation.gmailThreadId,
      },
      requestId: request.headers.get("Idempotency-Key") ?? `assign:${conversation.id}:${label.id}:${randomUUID()}`,
    }));
  }

  for (const label of labelsToUnassign) {
    operations.push(await createLabelOperation({
      mailboxId: mailbox.id,
      actorUserId,
      conversationId: conversation.id,
      labelId: label.id,
      type: "UNASSIGN",
      desiredPayload: {
        labelName: label.name,
        labelIds: parsed.data.labelIds,
        gmailThreadId: conversation.gmailThreadId,
      },
      requestId: request.headers.get("Idempotency-Key") ?? `unassign:${conversation.id}:${label.id}:${randomUUID()}`,
    }));
  }

  return json({ operations, state: operations.length ? "PENDING" : "SUCCEEDED" }, operations.length ? 202 : 200);
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
