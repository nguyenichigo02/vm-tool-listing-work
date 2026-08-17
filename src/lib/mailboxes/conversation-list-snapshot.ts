import { deriveConversationReplyState } from "./conversation-reply-state";

export type MailboxConversationListRow = {
  id: string;
  mailboxId: string;
  rtTicketId: number | null;
  subject: string | null;
  status: string;
  isUnread: boolean;
  articleCount: number;
  senderName: string | null;
  senderEmail: string | null;
  latestMessagePreview?: string | null;
  lastActivityAt: Date | null;
  lastCustomerMessageAt: Date | null;
  rtCreatedAt: Date | null;
  rtLastUpdatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  labels: Array<{
    label: {
      id: string;
      name: string;
      type: "USER" | "INBOX" | "SENT" | "IMPORTANT" | "STARRED";
      isMutable: boolean;
      state: string;
    };
  }>;
  internalNotes?: Array<{
    id: string;
    body: string;
    createdAt: Date;
  }>;
  responseMetric?: {
    customerMessageAt?: Date | null;
    responseStartedAt: Date;
    state?: "PENDING" | "COMPLETED";
    currentCycleId?: string | null;
    startDeferred?: boolean;
    latestAdminReplyAt: Date | null;
    latestAdminReplyActorUserId?: string | null;
    responseDurationMs: bigint | number | string | null;
    currentCycle?: {
      id: string;
      customerMessageAt: Date;
      state: "PENDING" | "COMPLETED";
    } | null;
  } | null;
};

export function normalizeMailboxConversationListRow(row: MailboxConversationListRow) {
  const updatedAt = row.lastActivityAt ?? row.rtLastUpdatedAt ?? row.updatedAt;
  const createdAt = row.rtCreatedAt ?? row.createdAt;
  const conversationId = row.rtTicketId == null ? `gmail:${row.id}` : String(row.rtTicketId);
  const latestMessagePreview = row.latestMessagePreview?.trim() || null;
  const replyState = deriveConversationReplyState({
    lastCustomerMessageAt: row.lastCustomerMessageAt,
    latestAdminReplyAt: row.responseMetric?.latestAdminReplyAt ?? null,
  });
  const currentCycle = row.responseMetric?.currentCycle;
  const customerMessageAt =
    row.responseMetric?.customerMessageAt ?? currentCycle?.customerMessageAt ?? row.lastCustomerMessageAt;
  const responseState =
    row.responseMetric?.state ?? currentCycle?.state ?? (row.responseMetric?.latestAdminReplyAt ? "COMPLETED" : "PENDING");
  const currentCycleId = row.responseMetric?.currentCycleId ?? currentCycle?.id ?? null;
  const startDeferred =
    row.responseMetric?.startDeferred
    ?? (customerMessageAt
      ? row.responseMetric!.responseStartedAt.getTime() > customerMessageAt.getTime()
      : false);

  return {
    id: conversationId,
    mailboxId: row.mailboxId,
    number: conversationId,
    subject: row.subject?.trim() || "(no subject)",
    status: row.status,
    updatedAt: updatedAt.toISOString(),
    createdAt: createdAt.toISOString(),
    articleCount: row.articleCount,
    fromName: row.senderName?.trim() || row.senderEmail?.trim() || "Unknown sender",
    fromEmail: row.senderEmail?.trim() || "",
    ...(latestMessagePreview ? { latestMessagePreview } : {}),
    labels: row.labels.map((join) => ({
      id: join.label.id,
      name: join.label.name,
      type: join.label.type,
      mutable: join.label.isMutable,
      state: join.label.state,
    })),
    internalNotes: (row.internalNotes ?? []).map((note) => ({
      id: note.id,
      body: note.body,
      createdAt: note.createdAt.toISOString(),
    })),
    responseMetric: row.responseMetric
      ? {
          customerMessageAt: customerMessageAt?.toISOString() ?? null,
          responseStartedAt: row.responseMetric.responseStartedAt.toISOString(),
          state: responseState,
          currentCycleId,
          startDeferred,
          latestAdminReplyAt: row.responseMetric.latestAdminReplyAt?.toISOString() ?? null,
          latestAdminReplyActorUserId: row.responseMetric.latestAdminReplyActorUserId,
          responseDurationMs: row.responseMetric.responseDurationMs?.toString() ?? null,
        }
      : null,
    replyState: replyState
      ? { kind: replyState.kind, repliedAt: replyState.repliedAt.toISOString() }
      : null,
    unread: row.isUnread,
    customerId: row.rtTicketId,
  };
}
