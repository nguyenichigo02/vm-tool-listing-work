import { type Job, Worker } from "bullmq";
import { redisConnection } from "@/lib/queue/queue";
import type { CatalogRefreshPayload } from "./catalog-types";
import { refreshCatalogSnapshot } from "./catalog-refresh";
import { PRINTIFY_CATALOG_REFRESH_QUEUE_NAME } from "./catalog-queue";

const globalForCatalogWorker = globalThis as unknown as {
  printifyCatalogRefreshWorker?: Worker<CatalogRefreshPayload>;
};

export function startPrintifyCatalogRefreshWorker(): Worker<CatalogRefreshPayload> {
  if (globalForCatalogWorker.printifyCatalogRefreshWorker) {
    return globalForCatalogWorker.printifyCatalogRefreshWorker;
  }

  const worker = new Worker<CatalogRefreshPayload>(
    PRINTIFY_CATALOG_REFRESH_QUEUE_NAME,
    processPrintifyCatalogRefreshJob,
    { connection: redisConnection, concurrency: 1 },
  );

  worker.on("completed", (job) => {
    console.log("[PrintifyCatalogWorker] Refresh completed", {
      jobId: job.id,
      blueprintId: job.data.blueprintId,
      printProviderId: job.data.printProviderId,
    });
  });
  worker.on("failed", (job, error) => {
    console.error("[PrintifyCatalogWorker] Refresh failed", {
      jobId: job?.id,
      blueprintId: job?.data.blueprintId,
      printProviderId: job?.data.printProviderId,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  globalForCatalogWorker.printifyCatalogRefreshWorker = worker;
  return worker;
}

export async function processPrintifyCatalogRefreshJob(
  job: Job<CatalogRefreshPayload>,
): Promise<{ freshness: string; variantCount: number }> {
  const result = await refreshCatalogSnapshot(job.data);
  return { freshness: result.freshness, variantCount: result.variants.length };
}
