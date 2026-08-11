import {
  classifyCatalogSnapshot,
  readCatalogSnapshot,
} from "./catalog-snapshot";
import type {
  CatalogFreshness,
  CatalogReadResult,
  CatalogRefreshPayload,
} from "./catalog-types";
import { CatalogUnavailableError } from "./catalog-types";
import { enqueueCatalogRefresh } from "./catalog-queue";
import { refreshCatalogSnapshot } from "./catalog-refresh";
import { recordCatalogEvent } from "./catalog-observability";

type CatalogRefresh = (payload: CatalogRefreshPayload) => Promise<CatalogReadResult>;

export interface CatalogServiceDependencies {
  readSnapshot: typeof readCatalogSnapshot;
  enqueueRefresh: typeof enqueueCatalogRefresh;
  refresh: CatalogRefresh;
  now?: () => Date;
}

const defaultDependencies: CatalogServiceDependencies = {
  readSnapshot: readCatalogSnapshot,
  enqueueRefresh: enqueueCatalogRefresh,
  refresh: refreshCatalogSnapshot,
};

export async function getCatalogVariants(
  input: {
    tenantId: string;
    blueprintId: number;
    printProviderId: number;
    preferredAccountId: string | null;
  },
  dependencies: CatalogServiceDependencies = defaultDependencies,
): Promise<CatalogReadResult> {
  const snapshot = await dependencies.readSnapshot({
    blueprintId: input.blueprintId,
    printProviderId: input.printProviderId,
    includeOutOfStock: true,
  });
  const payload: CatalogRefreshPayload = {
    tenantId: input.tenantId,
    blueprintId: input.blueprintId,
    printProviderId: input.printProviderId,
    includeOutOfStock: true,
    preferredAccountId: input.preferredAccountId,
  };

  if (!snapshot) {
    recordCatalogEvent(eventInput(input, { type: "cache.miss" }));
    return dependencies.refresh(payload);
  }

  const now = dependencies.now?.() ?? new Date();
  const freshness = classifyCatalogSnapshot(snapshot.fetchedAt, now);
  if (freshness === "fresh") {
    recordCatalogEvent(
      eventInput(input, {
        type: "cache.fresh_hit",
        freshness,
        ageMs: Math.max(0, now.getTime() - snapshot.fetchedAt.getTime()),
      }),
    );
    return toReadResult(snapshot, freshness);
  }

  if (freshness === "stale") {
    recordCatalogEvent(
      eventInput(input, {
        type: "cache.stale_hit",
        freshness,
        ageMs: Math.max(0, now.getTime() - snapshot.fetchedAt.getTime()),
      }),
    );
    void dependencies.enqueueRefresh(payload).catch((error) => {
      console.warn("[PrintifyCatalog] Failed to enqueue stale snapshot refresh:", {
        blueprintId: input.blueprintId,
        printProviderId: input.printProviderId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return toReadResult(snapshot, freshness);
  }

  try {
    return await dependencies.refresh(payload);
  } catch (error) {
    if (!(error instanceof CatalogUnavailableError)) throw error;
    recordCatalogEvent(
      eventInput(input, {
        type: "cache.emergency_stale",
        freshness,
        ageMs: Math.max(0, now.getTime() - snapshot.fetchedAt.getTime()),
        retryAfterMs: error.retryAt ? Math.max(0, error.retryAt.getTime() - Date.now()) : null,
      }),
    );
    return toReadResult(snapshot, "emergency-stale");
  }
}

function eventInput(
  input: {
    blueprintId: number;
    printProviderId: number;
  },
  event: Omit<Parameters<typeof recordCatalogEvent>[0], "blueprintId" | "printProviderId">,
): Parameters<typeof recordCatalogEvent>[0] {
  return {
    blueprintId: input.blueprintId,
    printProviderId: input.printProviderId,
    ...event,
  };
}

function toReadResult(
  snapshot: { variants: CatalogReadResult["variants"]; fetchedAt: Date; snapshotHash: string },
  freshness: CatalogFreshness,
): CatalogReadResult {
  return {
    variants: snapshot.variants,
    fetchedAt: snapshot.fetchedAt,
    snapshotHash: snapshot.snapshotHash,
    freshness,
  };
}
