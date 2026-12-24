import { type Job, Worker } from "bullmq";
import {
  FULFILLMENT_AUTO_SYNC_INTERVAL_MS,
  FULFILLMENT_AUTO_SYNC_JOB_ID,
  runFulfillmentAutoSyncForAllTenants,
} from "@/lib/fulfillment/auto-sync";
import {
  FULFILLMENT_AUTO_SYNC_QUEUE_NAME,
  getFulfillmentAutoSyncQueue,
  redisConnection,
} from "@/lib/queue/queue";

const globalForFulfillmentAutoSyncWorker = globalThis as unknown as {
  fulfillmentAutoSyncWorker?: Worker;
};

export async function scheduleFulfillmentAutoSync() {
  const queue = getFulfillmentAutoSyncQueue();
  return queue.add(
    "fulfillment-auto-sync-all-stores",
    {},
    {
      jobId: FULFILLMENT_AUTO_SYNC_JOB_ID,
      repeat: { every: FULFILLMENT_AUTO_SYNC_INTERVAL_MS },
      removeOnComplete: true,
      removeOnFail: 50,
    },
  );
}

export function startFulfillmentAutoSyncWorker(): Worker {
  if (globalForFulfillmentAutoSyncWorker.fulfillmentAutoSyncWorker) {
    return globalForFulfillmentAutoSyncWorker.fulfillmentAutoSyncWorker;
  }

  const worker = new Worker(
    FULFILLMENT_AUTO_SYNC_QUEUE_NAME,
    async (job: Job) => {
      if (job.name === "fulfillment-auto-sync-all-stores") {
        return runFulfillmentAutoSyncForAllTenants();
      }
      return null;
    },
    { connection: redisConnection, concurrency: 1, lockDuration: 180_000 },
  );

  worker.on("failed", (_job, error) => {
    console.error("[FulfillmentAutoSync] Job failed:", error.message);
  });

  void scheduleFulfillmentAutoSync().catch((error) => {
    console.error("[FulfillmentAutoSync] Failed to schedule repeatable sync:", error);
  });
  globalForFulfillmentAutoSyncWorker.fulfillmentAutoSyncWorker = worker;
  return worker;
}
