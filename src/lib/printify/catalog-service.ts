import { recordCatalogEvent } from "./catalog-observability";
import { enqueueCatalogRefresh } from "./catalog-queue";
import { refreshCatalogSnapshot } from "./catalog-refresh";
import { classifyCatalogSnapshot, readCatalogSnapshot } from "./catalog-snapshot";
import type { CatalogFreshness, CatalogReadResult, CatalogRefreshPayload } from "./catalog-types";
import { CatalogUnavailableError } from "./catalog-types";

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

const inFlightMissingSnapshotRefreshes = new Map<string, Promise<CatalogReadResult>>();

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
    return refreshMissingSnapshot(payload, dependencies);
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

async function refreshMissingSnapshot(
  payload: CatalogRefreshPayload,
  dependencies: CatalogServiceDependencies,
): Promise<CatalogReadResult> {
  const key = `${payload.blueprintId}:${payload.printProviderId}:oos`;
  const existing = inFlightMissingSnapshotRefreshes.get(key);
  if (existing) return existing;

  const refreshPromise = Promise.resolve().then(() => dependencies.refresh(payload));
  inFlightMissingSnapshotRefreshes.set(key, refreshPromise);

  try {
    return await refreshPromise;
  } catch (error) {
    if (error instanceof CatalogUnavailableError) {
      void dependencies.enqueueRefresh(payload).catch((enqueueError) => {
        console.warn("[PrintifyCatalog] Failed to enqueue missing snapshot refresh:", {
          blueprintId: payload.blueprintId,
          printProviderId: payload.printProviderId,
          error: enqueueError instanceof Error ? enqueueError.message : String(enqueueError),
        });
      });
    }
    throw error;
  } finally {
    if (inFlightMissingSnapshotRefreshes.get(key) === refreshPromise) {
      inFlightMissingSnapshotRefreshes.delete(key);
    }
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
