import { DelayedError, type Job, type Queue } from "bullmq";
import { prisma } from "@/lib/db";
import {
  getGmailLabelOperationsQueue,
  getGmailThreadActionsQueue,
  getMailboxBackfillQueue,
  getMailboxGmailThreadRepairQueue,
  getMailboxReplyConfirmationQueue,
  getMailboxReplyQueue,
  getMailboxResponseMetricsQueue,
  getMailboxSyncQueue,
  MAILBOX_BACKFILL_QUEUE_NAME,
  MAILBOX_RESPONSE_METRICS_QUEUE_NAME,
  MAILBOX_SYNC_QUEUE_NAME,
} from "@/lib/queue/queue";
import { GMAIL_ATTACHMENT_SCAN_VERSION } from "./gmail-attachment-scan-policy";
import {
  GMAIL_IMAP_COOLDOWN_BASE_MS,
  recordedGmailImapCooldown,
  recordGmailImapCooldown,
} from "./gmail-cooldown";
import { GMAIL_RATE_LIMIT_ERROR_CODE, isGmailRateLimitError } from "./gmail-errors";
import type { GmailThreadAction } from "./gmail-thread-action";
import { isMailboxImapRetryableError, mailboxImapRetryAfterMs } from "./imap-lock";
import type { MailboxReplyConfirmationStatus } from "./reply-status";

export interface MailboxSyncJobPayload {
  mailboxId: string;
}

export interface GmailThreadRepairJobPayload {
  mailboxId: string;
  conversationId: string;
  gmailThreadId: string;
}

export interface MailboxBackfillJobPayload {
  mailboxId: string;
  folder?: "INBOX" | "SENT";
  lastCommittedUid?: string;
}

export interface GmailLabelOperationJobPayload {
  operationId: string;
}

export interface GmailThreadActionJobPayload {
  mailboxId: string;
  conversationId: string;
  gmailThreadId: string;
  action: GmailThreadAction;
}

export interface MailboxResponseMetricsJobPayload {
  mailboxId?: string;
  tenantId?: string;
  cursorId?: string;
  batchSize?: number;
  minArticles?: number;
  onlyMissingDuration?: boolean;
  repliedOnly?: boolean;
  dryRun?: boolean;
}

export interface MailboxReplyJobPayload {
  tenantId: string;
  actorUserId: string;
  storeId: string;
  mailboxId: string;
  conversationToken: string;
  idempotencyKey: string;
  text: string;
  html?: string;
  attachmentIds: string[];
}

export interface MailboxComposeAttachmentPayload {
  filename: string;
  contentType: string;
  byteSize: number;
  storagePath: string;
}

export interface MailboxComposeJobPayload {
  tenantId: string;
  actorUserId: string;
  storeId: string;
  mailboxId: string;
  idempotencyKey: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  html?: string;
  attachments: MailboxComposeAttachmentPayload[];
}

export interface MailboxComposeConfirmationJobPayload {
  sendJobId: string;
  tenantId: string;
  actorUserId: string;
  storeId: string;
  mailboxId: string;
  rfcMessageId: string;
  reconciliationAttempts?: number;
}

export interface MailboxReplyConfirmationJobPayload {
  sendJobId: string;
  tenantId: string;
  actorUserId: string;
  storeId: string;
  mailboxId: string;
  conversationId: string;
  gmailThreadId: string;
  rfcMessageId: string;
  text: string;
  html?: string;
  contentType: string;
  attachmentIds: string[];
  reconciliationAttempts?: number;
}

export type MailboxOutboundJobPayload = MailboxReplyJobPayload | MailboxComposeJobPayload;
export type MailboxOutboundConfirmationJobPayload =
  | MailboxReplyConfirmationJobPayload
  | MailboxComposeConfirmationJobPayload;
export type MailboxReplyQueuePayload =
  | MailboxOutboundJobPayload
  | MailboxOutboundConfirmationJobPayload;

export interface MailboxReplyJobResult {
  status: "ACCEPTED" | "SENT" | "UNKNOWN";
  confirmationStatus?: MailboxReplyConfirmationStatus;
  gmailMessageId?: string;
  rfcMessageId?: string;
  confirmationJobId?: string;
  errorCode?: string;
  errorMessage?: string;
}

export const MAILBOX_SYNC_SCHEDULER_JOB_ID = "mailbox-sync-scheduler";
export const MAILBOX_SYNC_POLL_INTERVAL_MS = Number(
  process.env.MAILBOX_SYNC_POLL_INTERVAL_MS ?? 60_000,
);
export const MAILBOX_SYNC_RATE_LIMIT_BACKOFF_MS = Number(
  process.env.MAILBOX_SYNC_RATE_LIMIT_BACKOFF_MS ?? 60 * 60_000,
);
export const MAILBOX_BACKFILL_CHUNK_DELAY_MS = Number(
  process.env.MAILBOX_BACKFILL_CHUNK_DELAY_MS ?? 10_000,
);
export const MAILBOX_BACKFILL_RETRY_DELAY_MS = Number(
  process.env.MAILBOX_BACKFILL_RETRY_DELAY_MS ?? 10 * 60_000,
);
export const MAILBOX_RESPONSE_METRICS_CHUNK_DELAY_MS = Number(
  process.env.MAILBOX_RESPONSE_METRICS_CHUNK_DELAY_MS ?? 10_000,
);
export const GMAIL_THREAD_REPAIR_JOB_RETENTION_SECONDS = Number(
  process.env.GMAIL_THREAD_REPAIR_JOB_RETENTION_SECONDS ?? 300,
);
export const MAILBOX_REPLY_CONFIRMATION_RECONCILIATION_LIMIT = Number(
  process.env.MAILBOX_REPLY_CONFIRMATION_RECONCILIATION_LIMIT ?? 25,
);

type MailboxDelayedJob<TData> = Pick<Job<TData>, "data" | "moveToDelayed">;

export function isMailboxJobDeferrableError(error: unknown): boolean {
  return isMailboxImapRetryableError(error) || isGmailRateLimitError(error);
}

export async function deferMailboxJob<TData>(
  job: MailboxDelayedJob<TData>,
  token: string | undefined,
  error: unknown,
): Promise<never> {
  const mailboxId =
    typeof job.data === "object" &&
    job.data !== null &&
    typeof (job.data as { mailboxId?: unknown }).mailboxId === "string"
      ? (job.data as unknown as { mailboxId: string }).mailboxId
      : undefined;
  let cooldownDelay = mailboxImapRetryAfterMs(error);
  if (isGmailRateLimitError(error) && mailboxId) {
    const recordedDelay = recordedGmailImapCooldown(error);
    if (recordedDelay) {
      cooldownDelay = recordedDelay;
    } else {
      try {
        cooldownDelay = await recordGmailImapCooldown(mailboxId);
      } catch (cooldownError) {
        cooldownDelay = GMAIL_IMAP_COOLDOWN_BASE_MS;
        console.warn("[MailboxQueue] cooldown_record_failed", {
          mailboxId,
          error: cooldownError instanceof Error ? cooldownError.message : String(cooldownError),
        });
      }
    }
  }
  const delay = Math.min(Math.max(cooldownDelay, 5_000), 15 * 60_000);
  console.warn("[MailboxQueue] delaying transient mailbox job", {
    mailboxId: mailboxId ?? "unknown",
    delayMs: delay,
    error: error instanceof Error ? error.message : String(error),
  });
  await job.moveToDelayed(Date.now() + delay, token);
  throw new DelayedError();
}

export async function enqueueMailboxReply(
  input: MailboxReplyJobPayload,
  queue: Queue<MailboxReplyJobPayload> = getMailboxReplyQueue(),
) {
  return queue.add("send-mailbox-reply", input, {
    jobId: `reply-${input.idempotencyKey}`,
    attempts: 1,
    removeOnComplete: 100,
    removeOnFail: 100,
  });
}

export async function enqueueMailboxCompose(
  input: MailboxComposeJobPayload,
  queue: Queue<MailboxComposeJobPayload> = getMailboxReplyQueue(),
) {
  return queue.add("send-mailbox-message", input, {
    jobId: `compose-${input.mailboxId}-${input.idempotencyKey}`,
    attempts: 1,
    removeOnComplete: 100,
    removeOnFail: 100,
  });
}

export function gmailThreadActionDeduplicationId(
  input: Pick<GmailThreadActionJobPayload, "mailboxId" | "gmailThreadId">,
) {
  return `gmail-thread-action-${input.mailboxId}-${input.gmailThreadId}`;
}

export async function enqueueGmailThreadAction(
  input: GmailThreadActionJobPayload,
  queue: Queue<GmailThreadActionJobPayload> = getGmailThreadActionsQueue(),
) {
  return queue.add("gmail-thread-action", input, {
    delay: 250,
    priority: 1,
    attempts: 8,
    backoff: { type: "fixed", delay: 5_000 },
    deduplication: {
      id: gmailThreadActionDeduplicationId(input),
      replace: true,
      keepLastIfActive: true,
    },
    removeOnComplete: 100,
    removeOnFail: 100,
  });
}

export async function enqueueMailboxReplyConfirmation(
  input: MailboxReplyConfirmationJobPayload,
  queue: Queue<MailboxReplyConfirmationJobPayload> = getMailboxReplyConfirmationQueue(),
) {
  return queue.add("confirm-mailbox-reply", input, {
    jobId: `reply-confirm-${input.sendJobId}`,
    attempts: 8,
    backoff: { type: "exponential", delay: 5_000 },
    removeOnComplete: 100,
    removeOnFail: 100,
  });
}

export async function enqueueMailboxComposeConfirmation(
  input: MailboxComposeConfirmationJobPayload,
  queue: Queue<MailboxComposeConfirmationJobPayload> = getMailboxReplyConfirmationQueue(),
) {
  return queue.add("confirm-mailbox-message", input, {
    jobId: `compose-confirm-${input.sendJobId}`,
    attempts: 8,
    backoff: { type: "exponential", delay: 5_000 },
    removeOnComplete: 100,
    removeOnFail: 100,
  });
}

function isReconciliationCandidate(failedReason: string | undefined): boolean {
  const reason = failedReason?.toLowerCase() ?? "";
  return [
    "unexpected close",
    "closedafterconnecttls",
    "gmail_rate_limited",
    "gmail_imap_lock_busy",
    "gmail_imap_cooldown",
    "gmail_imap_lock_lost",
    "gmail_reply_not_found",
    "gmail_reply_not_in_sent",
    "gmail_reply_thread_mismatch",
    "gmail_message_not_found",
    "gmail_message_not_in_sent",
    "econnreset",
    "econnection",
    "esocket",
    "etimedout",
    "epipe",
  ].some((candidate) => reason.includes(candidate));
}

export async function reconcileFailedMailboxReplyConfirmations(
  queue: Queue<MailboxOutboundConfirmationJobPayload> = getMailboxReplyConfirmationQueue(),
) {
  const limit = Math.max(0, Math.floor(MAILBOX_REPLY_CONFIRMATION_RECONCILIATION_LIMIT));
  if (limit === 0) return { scanned: 0, requeued: 0 };
  const jobs = await queue.getJobs(["failed"], 0, limit - 1);
  let requeued = 0;
  for (const job of jobs) {
    if (!isReconciliationCandidate(job.failedReason)) continue;
    const reconciliationAttempts = Number(job.data.reconciliationAttempts ?? 0);
    if (!Number.isSafeInteger(reconciliationAttempts) || reconciliationAttempts >= 1) continue;
    const retryableJob = job as Job<MailboxOutboundConfirmationJobPayload>;
    await retryableJob.updateData({
      ...retryableJob.data,
      reconciliationAttempts: reconciliationAttempts + 1,
    });
    await retryableJob.retry("failed", { resetAttemptsMade: true });
    requeued += 1;
  }
  return { scanned: jobs.length, requeued };
}

export async function enqueueMailboxSync(
  mailboxId: string,
  queue: Queue<MailboxSyncJobPayload> = getMailboxSyncQueue(),
) {
  return queue.add(
    "sync-mailbox",
    { mailboxId },
    {
      jobId: `sync-${mailboxId}`,
      attempts: 5,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

export function gmailThreadRepairJobId(
  input: Pick<GmailThreadRepairJobPayload, "mailboxId" | "gmailThreadId">,
) {
  return `gmail-thread-repair-${input.mailboxId}-${input.gmailThreadId}`;
}

export async function enqueueGmailThreadRepair(
  input: GmailThreadRepairJobPayload,
  queue: Queue<GmailThreadRepairJobPayload> = getMailboxGmailThreadRepairQueue(),
) {
  const retention = {
    age: GMAIL_THREAD_REPAIR_JOB_RETENTION_SECONDS,
    count: 1000,
  };
  return queue.add("repair-gmail-thread", input, {
    jobId: gmailThreadRepairJobId(input),
    attempts: 5,
    backoff: { type: "fixed", delay: 30_000 },
    removeOnComplete: retention,
    removeOnFail: retention,
  });
}

type StaleGmailAttachmentConversation = {
  mailboxId: string;
  conversationId: string;
  gmailThreadId: string;
};

type StaleGmailAttachmentRepairDependencies = {
  findStaleConversations: (input: {
    scanVersion: number;
    take: number;
  }) => Promise<StaleGmailAttachmentConversation[]>;
  enqueueRepair: (input: GmailThreadRepairJobPayload) => Promise<unknown>;
};

const staleGmailAttachmentRepairDependencies: StaleGmailAttachmentRepairDependencies = {
  findStaleConversations: async ({ scanVersion, take }) => {
    const rows = await prisma.mailboxConversation.findMany({
      where: {
        mailbox: { isActive: true },
        messages: {
          some: {
            OR: [{ attachmentsScannedAt: null }, { attachmentScanVersion: { lt: scanVersion } }],
          },
        },
      },
      select: { id: true, mailboxId: true, gmailThreadId: true },
      orderBy: { updatedAt: "desc" },
      take,
    });
    return rows.map((row) => ({
      mailboxId: row.mailboxId,
      conversationId: row.id,
      gmailThreadId: row.gmailThreadId,
    }));
  },
  enqueueRepair: enqueueGmailThreadRepair,
};

export async function dispatchStaleGmailAttachmentRepairs(
  dependencies: StaleGmailAttachmentRepairDependencies = staleGmailAttachmentRepairDependencies,
) {
  const conversations = await dependencies.findStaleConversations({
    scanVersion: GMAIL_ATTACHMENT_SCAN_VERSION,
    take: 100,
  });
  await Promise.all(conversations.map((conversation) => dependencies.enqueueRepair(conversation)));
  return { enqueued: conversations.length };
}

export async function enqueueMailboxBackfill(
  input: string | MailboxBackfillJobPayload,
  queue: Queue<MailboxBackfillJobPayload> = getMailboxBackfillQueue(),
) {
  const data = typeof input === "string" ? { mailboxId: input } : input;
  const folder = data.folder ?? "INBOX";
  const lastCommittedUid = data.lastCommittedUid ?? "0";
  const delay = typeof input === "string" ? 0 : MAILBOX_BACKFILL_CHUNK_DELAY_MS;
  return queue.add(
    "backfill-mailbox",
    { ...data, folder, lastCommittedUid },
    {
      jobId: `backfill-${data.mailboxId}-${folder}-${lastCommittedUid}`,
      attempts: 20,
      backoff: { type: "fixed", delay: MAILBOX_BACKFILL_RETRY_DELAY_MS },
      delay,
      removeOnComplete: true,
      removeOnFail: 100,
    },
  );
}

export async function enqueueGmailLabelOperation(
  operationId: string,
  queue: Queue<GmailLabelOperationJobPayload> = getGmailLabelOperationsQueue(),
) {
  return queue.add(
    "gmail-label-operation",
    { operationId },
    {
      jobId: `label-${operationId}`,
      attempts: 5,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: 100,
      removeOnFail: 100,
    },
  );
}

export async function enqueueMailboxResponseMetricsRebuild(
  input: MailboxResponseMetricsJobPayload,
  queue: Queue<MailboxResponseMetricsJobPayload> = getMailboxResponseMetricsQueue(),
) {
  const scope = input.mailboxId ?? input.tenantId ?? "all";
  const cursor = input.cursorId ?? "start";
  return queue.add("rebuild-mailbox-response-metrics", input, {
    jobId: `response-metrics-${scope}-${cursor}`,
    attempts: 5,
    backoff: { type: "exponential", delay: 60_000 },
    delay: input.cursorId ? MAILBOX_RESPONSE_METRICS_CHUNK_DELAY_MS : 0,
    removeOnComplete: true,
    removeOnFail: 100,
  });
}

async function removeJobIfIdle(queue: Queue, jobId: string) {
  const job = await queue.getJob(jobId);
  if (!job) return;
  try {
    await job.remove();
  } catch {
    // Active jobs cannot be removed safely; workers already skip missing mailboxes.
  }
}

async function removeMailboxJobsByData(queue: Queue, mailboxId: string) {
  const jobs = await queue.getJobs(
    ["waiting", "delayed", "failed", "completed", "paused"],
    0,
    1000,
  );
  await Promise.all(
    jobs
      .filter((job) => (job.data as { mailboxId?: string }).mailboxId === mailboxId)
      .map((job) => job.remove().catch(() => undefined)),
  );
}

export async function removeMailboxJobs(mailboxId: string) {
  const [operations, syncQueue, repairQueue, backfillQueue, responseMetricsQueue, labelQueue] =
    await Promise.all([
      prisma.gmailLabelOperation.findMany({
        where: { mailboxId },
        select: { id: true },
      }),
      Promise.resolve(getMailboxSyncQueue()),
      Promise.resolve(getMailboxGmailThreadRepairQueue()),
      Promise.resolve(getMailboxBackfillQueue()),
      Promise.resolve(getMailboxResponseMetricsQueue()),
      Promise.resolve(getGmailLabelOperationsQueue()),
    ]);
  await Promise.all([
    removeJobIfIdle(syncQueue, `sync-${mailboxId}`),
    removeMailboxJobsByData(repairQueue, mailboxId),
    removeJobIfIdle(backfillQueue, `backfill-${mailboxId}`),
    removeMailboxJobsByData(backfillQueue, mailboxId),
    removeMailboxJobsByData(responseMetricsQueue, mailboxId),
    ...operations.map((operation) => removeJobIfIdle(labelQueue, `label-${operation.id}`)),
  ]);
}

export async function scheduleMailboxSyncDispatcher(queue: Queue = getMailboxSyncQueue()) {
  return queue.add(
    "dispatch-active-mailboxes",
    {},
    {
      jobId: MAILBOX_SYNC_SCHEDULER_JOB_ID,
      repeat: { every: MAILBOX_SYNC_POLL_INTERVAL_MS },
      removeOnComplete: true,
      removeOnFail: 50,
    },
  );
}

export async function dispatchActiveMailboxSyncs() {
  const [mailboxes, pendingLabelOperations] = await Promise.all([
    prisma.mailbox.findMany({
      where: {
        isActive: true,
        syncStatus: { in: ["PROVISIONING", "ACTIVE", "DEGRADED"] },
        OR: [
          { lastSyncErrorCode: { not: GMAIL_RATE_LIMIT_ERROR_CODE } },
          { lastSyncErrorCode: null },
          { updatedAt: { lte: new Date(Date.now() - MAILBOX_SYNC_RATE_LIMIT_BACKOFF_MS) } },
        ],
      },
      select: { id: true },
    }),
    prisma.gmailLabelOperation.findMany({
      where: { state: "PENDING" },
      select: { id: true },
      orderBy: { createdAt: "asc" },
      take: 500,
    }),
  ]);
  const [, attachmentRepairs] = await Promise.all([
    Promise.all([
      ...mailboxes.map((mailbox) => enqueueMailboxSync(mailbox.id)),
      ...pendingLabelOperations.map((operation) => enqueueGmailLabelOperation(operation.id)),
    ]),
    dispatchStaleGmailAttachmentRepairs(),
  ]);
  return {
    queue: MAILBOX_SYNC_QUEUE_NAME,
    backfillQueue: MAILBOX_BACKFILL_QUEUE_NAME,
    responseMetricsQueue: MAILBOX_RESPONSE_METRICS_QUEUE_NAME,
    enqueued: mailboxes.length,
    recoveredLabelOperations: pendingLabelOperations.length,
    recoveredAttachmentThreads: attachmentRepairs.enqueued,
  };
}
