import { type Job, Worker } from "bullmq";
import {
  processMailboxComposeConfirmationJob,
  processMailboxComposeJob,
} from "@/lib/mailboxes/compose-job";
import { processGmailThreadActionJob } from "@/lib/mailboxes/gmail-thread-action";
import { repairGmailThread } from "@/lib/mailboxes/gmail-thread-repair";
import { processGmailLabelOperation } from "@/lib/mailboxes/labels";
import {
  deferMailboxJob,
  dispatchActiveMailboxSyncs,
  enqueueMailboxBackfill,
  enqueueMailboxResponseMetricsRebuild,
  type GmailLabelOperationJobPayload,
  type GmailThreadActionJobPayload,
  type GmailThreadRepairJobPayload,
  isMailboxJobDeferrableError,
  type MailboxBackfillJobPayload,
  type MailboxComposeConfirmationJobPayload,
  type MailboxComposeJobPayload,
  type MailboxOutboundConfirmationJobPayload,
  type MailboxOutboundJobPayload,
  type MailboxReplyConfirmationJobPayload,
  type MailboxReplyJobPayload,
  type MailboxResponseMetricsJobPayload,
  type MailboxSyncJobPayload,
  reconcileFailedMailboxReplyConfirmations,
  scheduleMailboxSyncDispatcher,
} from "@/lib/mailboxes/queue";
import {
  processMailboxReplyConfirmationJob,
  processMailboxReplyJob,
} from "@/lib/mailboxes/reply-job";
import { rebuildMailboxResponseMetricsBatch } from "@/lib/mailboxes/response-metrics";
import { backfillMailbox, type SyncMailboxResult, syncMailbox } from "@/lib/mailboxes/sync";
import {
  GMAIL_LABEL_OPERATIONS_QUEUE_NAME,
  GMAIL_THREAD_ACTIONS_QUEUE_NAME,
  getMailboxBackfillQueue,
  MAILBOX_BACKFILL_QUEUE_NAME,
  MAILBOX_GMAIL_THREAD_REPAIR_QUEUE_NAME,
  MAILBOX_REPLY_CONFIRMATION_QUEUE_NAME,
  MAILBOX_REPLY_QUEUE_NAME,
  MAILBOX_RESPONSE_METRICS_QUEUE_NAME,
  MAILBOX_SYNC_QUEUE_NAME,
  redisConnection,
} from "@/lib/queue/queue";

const globalForMailboxWorkers = globalThis as unknown as {
  mailboxSyncWorker?: Worker<MailboxSyncJobPayload>;
  mailboxGmailThreadRepairWorker?: Worker<GmailThreadRepairJobPayload>;
  mailboxBackfillWorker?: Worker<MailboxBackfillJobPayload>;
  mailboxResponseMetricsWorker?: Worker<MailboxResponseMetricsJobPayload>;
  gmailLabelOperationsWorker?: Worker<GmailLabelOperationJobPayload>;
  gmailThreadActionWorker?: Worker<GmailThreadActionJobPayload>;
  mailboxReplyWorker?: Worker<MailboxOutboundJobPayload>;
  mailboxReplyConfirmationWorker?: Worker<MailboxOutboundConfirmationJobPayload>;
};

async function withMailboxJobDeferral<TData, TResult>(
  job: Job<TData>,
  token: string | undefined,
  action: () => Promise<TResult>,
): Promise<TResult> {
  try {
    return await action();
  } catch (error) {
    if (isMailboxJobDeferrableError(error)) {
      return deferMailboxJob(job, token, error);
    }
    throw error;
  }
}

async function hasPendingBackfill(mailboxId: string) {
  const jobs = await getMailboxBackfillQueue().getJobs(
    ["waiting", "active", "delayed", "paused"],
    0,
    100,
  );
  return jobs.some((job) => job.data.mailboxId === mailboxId);
}

export const MAILBOX_SYNC_WORKER_CONCURRENCY = Number(
  process.env.MAILBOX_SYNC_WORKER_CONCURRENCY ?? 1,
);
export const MAILBOX_SYNC_WORKER_LOCK_DURATION_MS = Number(
  process.env.MAILBOX_SYNC_WORKER_LOCK_DURATION_MS ?? 900_000,
);
export const MAILBOX_BACKFILL_WORKER_CONCURRENCY = Number(
  process.env.MAILBOX_BACKFILL_WORKER_CONCURRENCY ?? 1,
);
export const MAILBOX_GMAIL_THREAD_REPAIR_WORKER_CONCURRENCY = Number(
  process.env.MAILBOX_GMAIL_THREAD_REPAIR_WORKER_CONCURRENCY ?? 2,
);
export const MAILBOX_RESPONSE_METRICS_WORKER_CONCURRENCY = Number(
  process.env.MAILBOX_RESPONSE_METRICS_WORKER_CONCURRENCY ?? 1,
);
export const GMAIL_LABEL_OPERATIONS_WORKER_CONCURRENCY = Number(
  process.env.GMAIL_LABEL_OPERATIONS_WORKER_CONCURRENCY ?? 2,
);
export const GMAIL_THREAD_ACTIONS_WORKER_CONCURRENCY = Number(
  process.env.GMAIL_THREAD_ACTIONS_WORKER_CONCURRENCY ?? 4,
);
export const MAILBOX_REPLY_WORKER_CONCURRENCY = Number(
  process.env.MAILBOX_REPLY_WORKER_CONCURRENCY ?? 1,
);
export const MAILBOX_REPLY_CONFIRMATION_WORKER_CONCURRENCY = Number(
  process.env.MAILBOX_REPLY_CONFIRMATION_WORKER_CONCURRENCY ?? 2,
);
export const MAILBOX_REPLY_WORKER_LOCK_DURATION_MS = Number(
  process.env.MAILBOX_REPLY_WORKER_LOCK_DURATION_MS ?? 900_000,
);

export async function startMailboxSyncWorker() {
  if (!globalForMailboxWorkers.mailboxSyncWorker) {
    globalForMailboxWorkers.mailboxSyncWorker = new Worker<MailboxSyncJobPayload>(
      MAILBOX_SYNC_QUEUE_NAME,
      async (job: Job<MailboxSyncJobPayload>, token) =>
        withMailboxJobDeferral(job, token, async () => {
          if (job.name === "dispatch-active-mailboxes") {
            return dispatchActiveMailboxSyncs();
          }
          if (await hasPendingBackfill(job.data.mailboxId)) {
            console.log(
              `[MailboxSync] skip mailboxId=${job.data.mailboxId} reason=backfill_pending`,
            );
            return serializeSyncMailboxResult({
              mailboxId: job.data.mailboxId,
              skipped: true,
              imported: 0,
              inherited: 0,
              lastCommittedUid: BigInt(0),
            });
          }
          return serializeSyncMailboxResult(await syncMailbox(job.data.mailboxId));
        }),
      {
        connection: redisConnection,
        concurrency: MAILBOX_SYNC_WORKER_CONCURRENCY,
        lockDuration: MAILBOX_SYNC_WORKER_LOCK_DURATION_MS,
        maxStalledCount: 1,
      },
    );
  }
  await scheduleMailboxSyncDispatcher();
  return globalForMailboxWorkers.mailboxSyncWorker;
}

export function startGmailThreadRepairWorker() {
  if (!globalForMailboxWorkers.mailboxGmailThreadRepairWorker) {
    globalForMailboxWorkers.mailboxGmailThreadRepairWorker =
      new Worker<GmailThreadRepairJobPayload>(
        MAILBOX_GMAIL_THREAD_REPAIR_QUEUE_NAME,
        (job: Job<GmailThreadRepairJobPayload>, token) =>
          withMailboxJobDeferral(job, token, () => repairGmailThread(job.data)),
        {
          connection: redisConnection,
          concurrency: MAILBOX_GMAIL_THREAD_REPAIR_WORKER_CONCURRENCY,
          lockDuration: MAILBOX_SYNC_WORKER_LOCK_DURATION_MS,
          maxStalledCount: 1,
        },
      );
  }
  return globalForMailboxWorkers.mailboxGmailThreadRepairWorker;
}

export function startMailboxBackfillWorker() {
  if (!globalForMailboxWorkers.mailboxBackfillWorker) {
    globalForMailboxWorkers.mailboxBackfillWorker = new Worker<MailboxBackfillJobPayload>(
      MAILBOX_BACKFILL_QUEUE_NAME,
      async (job: Job<MailboxBackfillJobPayload>, token) =>
        withMailboxJobDeferral(job, token, async () => {
          const result = await backfillMailbox(job.data);
          if (result.backfillNext) {
            await enqueueMailboxBackfill(result.backfillNext);
          }
          return serializeSyncMailboxResult(result);
        }),
      {
        connection: redisConnection,
        concurrency: MAILBOX_BACKFILL_WORKER_CONCURRENCY,
        lockDuration: MAILBOX_SYNC_WORKER_LOCK_DURATION_MS,
        maxStalledCount: 1,
      },
    );
  }
  return globalForMailboxWorkers.mailboxBackfillWorker;
}

export function startMailboxResponseMetricsWorker() {
  if (!globalForMailboxWorkers.mailboxResponseMetricsWorker) {
    globalForMailboxWorkers.mailboxResponseMetricsWorker =
      new Worker<MailboxResponseMetricsJobPayload>(
        MAILBOX_RESPONSE_METRICS_QUEUE_NAME,
        async (job: Job<MailboxResponseMetricsJobPayload>) => {
          const result = await rebuildMailboxResponseMetricsBatch({
            ...job.data,
            dryRun: job.data.dryRun ?? false,
          });
          console.log(
            `[MailboxResponseMetrics] chunk_done mailboxId=${job.data.mailboxId ?? "all"} cursor=${job.data.cursorId ?? "start"} examined=${result.examined} created=${result.created ?? 0} completed=${result.completed ?? result.replied} pending=${result.pending ?? 0} skipped=${result.skipped} failures=${result.failures ?? 0} next=${result.nextCursorId ?? "done"}`,
          );
          if (result.nextCursorId) {
            await enqueueMailboxResponseMetricsRebuild({
              ...job.data,
              cursorId: result.nextCursorId,
            });
          }
          return result;
        },
        {
          connection: redisConnection,
          concurrency: MAILBOX_RESPONSE_METRICS_WORKER_CONCURRENCY,
          lockDuration: MAILBOX_SYNC_WORKER_LOCK_DURATION_MS,
          maxStalledCount: 1,
        },
      );
  }
  return globalForMailboxWorkers.mailboxResponseMetricsWorker;
}

export function startGmailLabelOperationsWorker() {
  if (globalForMailboxWorkers.gmailLabelOperationsWorker) {
    return globalForMailboxWorkers.gmailLabelOperationsWorker;
  }
  globalForMailboxWorkers.gmailLabelOperationsWorker = new Worker<GmailLabelOperationJobPayload>(
    GMAIL_LABEL_OPERATIONS_QUEUE_NAME,
    (job: Job<GmailLabelOperationJobPayload>, token) =>
      withMailboxJobDeferral(job, token, () => processGmailLabelOperation(job.data.operationId)),
    {
      connection: redisConnection,
      concurrency: GMAIL_LABEL_OPERATIONS_WORKER_CONCURRENCY,
      lockDuration: MAILBOX_SYNC_WORKER_LOCK_DURATION_MS,
      maxStalledCount: 1,
    },
  );
  return globalForMailboxWorkers.gmailLabelOperationsWorker;
}

export function startGmailThreadActionWorker() {
  if (globalForMailboxWorkers.gmailThreadActionWorker) {
    return globalForMailboxWorkers.gmailThreadActionWorker;
  }
  globalForMailboxWorkers.gmailThreadActionWorker = new Worker<GmailThreadActionJobPayload>(
    GMAIL_THREAD_ACTIONS_QUEUE_NAME,
    (job: Job<GmailThreadActionJobPayload>, token) =>
      withMailboxJobDeferral(job, token, () => processGmailThreadActionJob(job.data)),
    {
      connection: redisConnection,
      concurrency: GMAIL_THREAD_ACTIONS_WORKER_CONCURRENCY,
      lockDuration: MAILBOX_SYNC_WORKER_LOCK_DURATION_MS,
      maxStalledCount: 1,
    },
  );
  return globalForMailboxWorkers.gmailThreadActionWorker;
}

export function startMailboxReplyWorker() {
  if (!globalForMailboxWorkers.mailboxReplyWorker) {
    globalForMailboxWorkers.mailboxReplyWorker = new Worker<MailboxOutboundJobPayload>(
      MAILBOX_REPLY_QUEUE_NAME,
      (job: Job<MailboxOutboundJobPayload>) =>
        job.name === "send-mailbox-message"
          ? processMailboxComposeJob(job.data as MailboxComposeJobPayload, (progress) =>
              job.updateProgress(progress),
            )
          : processMailboxReplyJob(job.data as MailboxReplyJobPayload, (progress) =>
              job.updateProgress(progress),
            ),
      {
        connection: redisConnection,
        concurrency: MAILBOX_REPLY_WORKER_CONCURRENCY,
        lockDuration: MAILBOX_REPLY_WORKER_LOCK_DURATION_MS,
        maxStalledCount: 1,
      },
    );
  }
  return globalForMailboxWorkers.mailboxReplyWorker;
}

export function startMailboxReplyConfirmationWorker() {
  if (!globalForMailboxWorkers.mailboxReplyConfirmationWorker) {
    globalForMailboxWorkers.mailboxReplyConfirmationWorker =
      new Worker<MailboxOutboundConfirmationJobPayload>(
        MAILBOX_REPLY_CONFIRMATION_QUEUE_NAME,
        (job: Job<MailboxOutboundConfirmationJobPayload>, token) =>
          withMailboxJobDeferral(job, token, () =>
            job.name === "confirm-mailbox-message"
              ? processMailboxComposeConfirmationJob(
                  job.data as MailboxComposeConfirmationJobPayload,
                  (progress) => job.updateProgress(progress),
                )
              : processMailboxReplyConfirmationJob(
                  job.data as MailboxReplyConfirmationJobPayload,
                  (progress) => job.updateProgress(progress),
                ),
          ),
        {
          connection: redisConnection,
          concurrency: MAILBOX_REPLY_CONFIRMATION_WORKER_CONCURRENCY,
          lockDuration: MAILBOX_REPLY_WORKER_LOCK_DURATION_MS,
          maxStalledCount: 1,
        },
      );
    void reconcileFailedMailboxReplyConfirmations()
      .then((result) => {
        if (result.requeued > 0) {
          console.log(
            `[MailboxReplyConfirmation] reconciled_failed_jobs scanned=${result.scanned} requeued=${result.requeued}`,
          );
        }
      })
      .catch((error) => {
        console.warn(
          "[MailboxReplyConfirmation] failed to reconcile failed jobs",
          error instanceof Error ? error.message : String(error),
        );
      });
  }
  return globalForMailboxWorkers.mailboxReplyConfirmationWorker;
}

export function serializeSyncMailboxResult(result: SyncMailboxResult) {
  return JSON.parse(
    JSON.stringify(
      {
        ...result,
        lastCommittedUid: result.lastCommittedUid.toString(),
      },
      (_, value) => (typeof value === "bigint" ? value.toString() : value),
    ),
  );
}
