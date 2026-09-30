import Redis from "ioredis";
import { prisma } from "@/lib/db";
import { getPublishExternalReconcileJobId, getPublishQueue } from "@/lib/publish/queue";

const PROMOTE_THROTTLE_MS = 30_000;
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

type WaitingJob = {
  publishAttemptId: string | null;
  nextRetryAt: Date | null;
  listing: {
    id: string;
    tenantId: string;
    wizardDraftId: string | null;
    activePublishAttemptId: string | null;
  };
};

type PromotableJob = {
  getState(): Promise<string>;
  promote(): Promise<void>;
};

export type PromoteDeps = {
  findWaitingJobs(storeId: string): Promise<WaitingJob[]>;
  getJob(jobId: string): Promise<PromotableJob | null | undefined>;
  acquireThrottle(key: string): Promise<boolean>;
};

let throttleRedis: Redis | null = null;

const defaultDeps: PromoteDeps = {
  findWaitingJobs: (storeId) =>
    prisma.publishJob.findMany({
      where: {
        stage: "SHOPIFY",
        status: "WAITING_EXTERNAL",
        publishAttemptId: { not: null },
        attempt: { status: { in: ["PENDING", "RUNNING"] } },
        listing: { storeId },
      },
      select: {
        publishAttemptId: true,
        nextRetryAt: true,
        listing: {
          select: { id: true, tenantId: true, wizardDraftId: true, activePublishAttemptId: true },
        },
      },
    }),
  getJob: (jobId) => getPublishQueue().getJob(jobId),
  acquireThrottle: async (key) => {
    throttleRedis ??= new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    const result = await throttleRedis.set(key, "1", "PX", PROMOTE_THROTTLE_MS, "NX");
    return result === "OK";
  },
};

export async function promoteWaitingExternalReconcileForStore(
  storeId: string,
  deps: PromoteDeps = defaultDeps,
): Promise<number> {
  const waitingJobs = await deps.findWaitingJobs(storeId);
  let promoted = 0;

  for (const waiting of waitingJobs) {
    const { publishAttemptId, nextRetryAt, listing } = waiting;
    if (!publishAttemptId || !nextRetryAt || !listing.wizardDraftId) continue;
    if (listing.activePublishAttemptId !== publishAttemptId) continue;

    const jobId = getPublishExternalReconcileJobId(
      { listingId: listing.id, publishAttemptId },
      nextRetryAt,
    );
    const job = await deps.getJob(jobId);
    if (!job || (await job.getState()) !== "delayed") continue;
    if (!(await deps.acquireThrottle(`publish:webhook-promote:${publishAttemptId}`))) continue;

    await job.promote();
    promoted += 1;
  }

  return promoted;
}
