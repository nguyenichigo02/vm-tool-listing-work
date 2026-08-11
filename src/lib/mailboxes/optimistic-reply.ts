import { GMAIL_CONFIRMATION_WARNING } from "./reply-status";

export type OptimisticReplyStatus =
  | "QUEUED"
  | "SENDING"
  | "VERIFYING"
  | "SENT"
  | "FAILED"
  | "UNKNOWN";
export type OptimisticReplyConfirmationStatus = "PENDING" | "CONFIRMED" | "UNKNOWN";

export interface PendingReplyJobSnapshot {
  jobId: string;
  conversationId: string;
  storeId: string;
  mailboxId: string;
  startedAt: number;
  optimisticThreadId: string;
  smtpAccepted?: boolean;
}

export interface OptimisticReplyThreadLike {
  id: string | number;
  conversationId: string;
  createdAt: string;
  optimistic?: boolean;
  optimisticStatus?: OptimisticReplyStatus;
  optimisticError?: string;
  confirmationStatus?: OptimisticReplyConfirmationStatus;
  gmailMessageId?: string;
}

export interface PendingReplySnapshot<
  T extends OptimisticReplyThreadLike = OptimisticReplyThreadLike,
> {
  job: PendingReplyJobSnapshot;
  reply: T;
}

export function serializePendingReplySnapshot<T extends OptimisticReplyThreadLike>(
  snapshot: PendingReplySnapshot<T>,
): string {
  return JSON.stringify(snapshot);
}

function isPendingReplyJobSnapshot(value: unknown): value is PendingReplyJobSnapshot {
  if (!value || typeof value !== "object") return false;
  const job = value as Partial<PendingReplyJobSnapshot>;
  return (
    typeof job.jobId === "string" &&
    typeof job.conversationId === "string" &&
    typeof job.storeId === "string" &&
    typeof job.mailboxId === "string" &&
    typeof job.startedAt === "number" &&
    Number.isFinite(job.startedAt) &&
    typeof job.optimisticThreadId === "string" &&
    (job.smtpAccepted === undefined || typeof job.smtpAccepted === "boolean")
  );
}

function isOptimisticReplyThreadLike(value: unknown): value is OptimisticReplyThreadLike {
  if (!value || typeof value !== "object") return false;
  const reply = value as Partial<OptimisticReplyThreadLike>;
  return (
    (typeof reply.id === "string" || typeof reply.id === "number") &&
    typeof reply.conversationId === "string" &&
    typeof reply.createdAt === "string"
  );
}

export function parsePendingReplySnapshot<
  T extends OptimisticReplyThreadLike = OptimisticReplyThreadLike,
>(raw: string): PendingReplySnapshot<T> | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const snapshot = value as Partial<PendingReplySnapshot<T>>;
    return isPendingReplyJobSnapshot(snapshot.job) && isOptimisticReplyThreadLike(snapshot.reply)
      ? (snapshot as PendingReplySnapshot<T>)
      : null;
  } catch {
    return null;
  }
}

export function mergeOptimisticReplies<T extends OptimisticReplyThreadLike>(
  threads: T[],
  optimisticReplies: T[],
): T[] {
  const existingIds = new Set(threads.map((thread) => String(thread.id)));
  return [
    ...threads,
    ...optimisticReplies.filter((thread) => !existingIds.has(String(thread.id))),
  ].sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime());
}

export function updateOptimisticReplyStatus<T extends OptimisticReplyThreadLike>(
  replies: T[],
  replyId: string,
  status: OptimisticReplyStatus,
  error?: string,
  confirmationStatus?: OptimisticReplyConfirmationStatus,
): T[] {
  return replies.map((reply) =>
    String(reply.id) === replyId
      ? {
          ...reply,
          optimisticStatus: status,
          optimisticError: error,
          ...(confirmationStatus ? { confirmationStatus } : {}),
        }
      : reply,
  );
}

export function updatePendingReplySnapshotStatus<T extends OptimisticReplyThreadLike>(
  snapshot: PendingReplySnapshot<T>,
  status: OptimisticReplyStatus,
  error?: string,
  confirmationStatus?: OptimisticReplyConfirmationStatus,
  gmailMessageId?: string,
): PendingReplySnapshot<T> {
  const [updatedReply] = updateOptimisticReplyStatus(
    [snapshot.reply],
    String(snapshot.reply.id),
    status,
    error,
    confirmationStatus,
  );
  return {
    job: {
      ...snapshot.job,
      ...(status === "SENT" ? { smtpAccepted: true } : {}),
    },
    reply: {
      ...updatedReply,
      ...(gmailMessageId ? { gmailMessageId } : {}),
    },
  };
}

export function resolveReplyTrackingLoss(smtpAccepted: boolean): {
  status: OptimisticReplyStatus;
  error: string;
  confirmationStatus?: OptimisticReplyConfirmationStatus;
} {
  if (smtpAccepted) {
    return {
      status: "SENT",
      error: GMAIL_CONFIRMATION_WARNING,
      confirmationStatus: "UNKNOWN",
    };
  }
  return {
    status: "UNKNOWN",
    error: "Reply status expired. Check Sent before retrying.",
  };
}

export function removePersistedOptimisticReplies<T extends OptimisticReplyThreadLike>(
  optimisticReplies: T[],
  persistedThreads: OptimisticReplyThreadLike[],
): T[] {
  const persistedIds = new Set(persistedThreads.map((thread) => String(thread.id)));
  return optimisticReplies.filter(
    (reply) => !reply.gmailMessageId || !persistedIds.has(`gmail-${reply.gmailMessageId}`),
  );
}
