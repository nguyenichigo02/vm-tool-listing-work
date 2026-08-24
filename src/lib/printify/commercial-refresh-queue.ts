import { Queue } from "bullmq";
import { redisConnection } from "@/lib/queue/queue";

export const PRINTIFY_COMMERCIAL_REFRESH_QUEUE_NAME = "printify-commercial-refresh";

export type CommercialRefreshPayload = {
  storeId: string;
  blueprintId: number;
  printProviderId: number;
};

export const COMMERCIAL_REFRESH_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: "exponential" as const,
    delay: 30_000,
  },
  removeOnComplete: 100,
  removeOnFail: 100,
};

const globalForCommercialRefreshQueue = globalThis as unknown as {
  printifyCommercialRefreshQueue?: Queue<CommercialRefreshPayload>;
};

export function commercialRefreshJobId(payload: CommercialRefreshPayload): string {
  return `printify-commercial-${payload.storeId}-${payload.blueprintId}-${payload.printProviderId}`;
}

export function shouldRequeueCommercialRefreshJob(state: string): boolean {
  return state === "failed" || state === "completed";
}

export function getPrintifyCommercialRefreshQueue(): Queue<CommercialRefreshPayload> {
  if (!globalForCommercialRefreshQueue.printifyCommercialRefreshQueue) {
    globalForCommercialRefreshQueue.printifyCommercialRefreshQueue = new Queue(
      PRINTIFY_COMMERCIAL_REFRESH_QUEUE_NAME,
      {
        connection: redisConnection,
        defaultJobOptions: COMMERCIAL_REFRESH_JOB_OPTIONS,
      },
    );
  }
  return globalForCommercialRefreshQueue.printifyCommercialRefreshQueue;
}

export async function enqueueCommercialRefresh(payload: CommercialRefreshPayload): Promise<void> {
  const queue = getPrintifyCommercialRefreshQueue();
  const jobId = commercialRefreshJobId(payload);
  const existing = await queue.getJob(jobId);

  if (existing) {
    const state = await existing.getState();
    if (!shouldRequeueCommercialRefreshJob(state)) return;
    await existing.remove();
  }

  await queue.add("refresh-printify-commercial", payload, { jobId });
}
