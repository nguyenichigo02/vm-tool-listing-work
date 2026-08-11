import { Queue } from "bullmq";
import { redisConnection } from "@/lib/queue/queue";
import type { CatalogRefreshPayload } from "./catalog-types";

export const PRINTIFY_CATALOG_REFRESH_QUEUE_NAME = "printify-catalog-refresh";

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
        defaultJobOptions: {
          attempts: 1,
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      },
    );
  }
  return globalForCatalogQueue.printifyCatalogRefreshQueue;
}

export async function enqueueCatalogRefresh(payload: CatalogRefreshPayload): Promise<void> {
  await getPrintifyCatalogRefreshQueue().add("refresh-printify-catalog", payload, {
    jobId: catalogRefreshJobId(payload),
  });
}
