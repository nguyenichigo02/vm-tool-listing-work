import { type Job, Worker } from "bullmq";
import { redisConnection } from "@/lib/queue/queue";
import { getClientForStore } from "./account";
import {
  type CommercialRefreshPayload,
  PRINTIFY_COMMERCIAL_REFRESH_QUEUE_NAME,
} from "./commercial-refresh-queue";
import { ensureVariantCostCache } from "./variant-catalog";

const globalForCommercialRefreshWorker = globalThis as unknown as {
  printifyCommercialRefreshWorker?: Worker<CommercialRefreshPayload>;
};

export function startPrintifyCommercialRefreshWorker(): Worker<CommercialRefreshPayload> {
  if (globalForCommercialRefreshWorker.printifyCommercialRefreshWorker) {
    return globalForCommercialRefreshWorker.printifyCommercialRefreshWorker;
  }

  const worker = new Worker<CommercialRefreshPayload>(
    PRINTIFY_COMMERCIAL_REFRESH_QUEUE_NAME,
    processPrintifyCommercialRefreshJob,
    { connection: redisConnection, concurrency: 1 },
  );

  worker.on("completed", (job) => {
    console.log("[PrintifyCommercialWorker] Refresh completed", {
      jobId: job.id,
      storeId: job.data.storeId,
      blueprintId: job.data.blueprintId,
      printProviderId: job.data.printProviderId,
    });
  });
  worker.on("failed", (job, error) => {
    console.error("[PrintifyCommercialWorker] Refresh failed", {
      jobId: job?.id,
      storeId: job?.data.storeId,
      blueprintId: job?.data.blueprintId,
      printProviderId: job?.data.printProviderId,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  globalForCommercialRefreshWorker.printifyCommercialRefreshWorker = worker;
  return worker;
}

export async function processPrintifyCommercialRefreshJob(
  job: Job<CommercialRefreshPayload>,
): Promise<{ variantCount: number }> {
  const account = await getClientForStore(job.data.storeId);

  try {
    const variants = await ensureVariantCostCache({
      client: account.client,
      printifyShopId: account.printifyShopId,
      externalShopId: account.externalShopId,
      tenantId: account.tenantId,
      blueprintId: job.data.blueprintId,
      printProviderId: job.data.printProviderId,
      preferredAccountId: account.merchantAccountId,
    });

    return { variantCount: variants.length };
  } finally {
    account.close();
  }
}
