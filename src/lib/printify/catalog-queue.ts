import { Queue } from "bullmq";
import { redisConnection } from "@/lib/queue/queue";
import type { CatalogRefreshPayload } from "./catalog-types";
import {
  PRINTIFY_REFRESH_JOB_RETENTION_SECONDS,
  shouldRequeueTerminalRefreshJob,
} from "./refresh-queue-policy";

export const PRINTIFY_CATALOG_REFRESH_QUEUE_NAME = "printify-catalog-refresh";

export const CATALOG_REFRESH_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: "exponential" as const,
    delay: 30_000,
  },
  removeOnComplete: { age: PRINTIFY_REFRESH_JOB_RETENTION_SECONDS },
  removeOnFail: { age: PRINTIFY_REFRESH_JOB_RETENTION_SECONDS },
};

const globalForCatalogQueue = globalThis as unknown as {
  printifyCatalogRefreshQueue?: Queue<CatalogRefreshPayload>;
};

export function catalogRefreshJobId(payload: CatalogRefreshPayload): string {
  return `printify-catalog-${payload.blueprintId}-${payload.printProviderId}-oos`;
}

export function getPrintifyCatalogRefreshQueue(): Queue<CatalogRefreshPayload> {
  if (!globalForCatalogQueue.printifyCatalogRefreshQueue) {
    globalForCatalogQueue.printifyCatalogRefreshQueue = new Queue<CatalogRefreshPayload>(
      PRINTIFY_CATALOG_REFRESH_QUEUE_NAME,
      {
        connection: redisConnection,
        defaultJobOptions: CATALOG_REFRESH_JOB_OPTIONS,
      },
    );
  }
  return globalForCatalogQueue.printifyCatalogRefreshQueue;
}

export function shouldRequeueCatalogRefreshJob(
  state: string,
  finishedOn: number | undefined,
  nowMs = Date.now(),
): boolean {
  return shouldRequeueTerminalRefreshJob(state, finishedOn, nowMs);
}

export async function enqueueCatalogRefresh(payload: CatalogRefreshPayload): Promise<void> {
  const queue = getPrintifyCatalogRefreshQueue();
  const jobId = catalogRefreshJobId(payload);
  const existing = await queue.getJob(jobId);

  if (existing) {
    const state = await existing.getState();
    if (!shouldRequeueCatalogRefreshJob(state, existing.finishedOn)) return;
    await existing.remove();
  }

  await queue.add("refresh-printify-catalog", payload, { jobId });
}
