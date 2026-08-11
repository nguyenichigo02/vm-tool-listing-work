import { getClientForPrintifyAccount, getClientForStore } from "./account";
import {
  acquireCatalogRefreshLease,
  markCatalogAccountUsed,
  reserveCatalogBudget,
  type CatalogLease,
  type CatalogRedis,
} from "./catalog-coordination";
import { listEligibleCatalogAccounts } from "./catalog-account-pool";
import {
  hashCatalogVariants,
  readCatalogSnapshot,
  replaceCatalogSnapshot,
} from "./catalog-snapshot";
import {
  CatalogUnavailableError,
  type CatalogReadResult,
  type CatalogRefreshPayload,
  type CatalogSnapshotVariant,
} from "./catalog-types";
import {
  PrintifyAuthenticationError,
  PrintifyPermissionError,
  PrintifyRateLimitError,
} from "./client";

type StoreClientContext = Awaited<ReturnType<typeof getClientForStore>>;

export interface CatalogRefreshDependencies {
  acquireLease: typeof acquireCatalogRefreshLease;
  listAccounts: typeof listEligibleCatalogAccounts;
  createClient: typeof getClientForPrintifyAccount;
  reserveBudget: typeof reserveCatalogBudget;
  markAccountUsed: typeof markCatalogAccountUsed;
  readSnapshot: typeof readCatalogSnapshot;
  replaceSnapshot: typeof replaceCatalogSnapshot;
}

const defaultDependencies: CatalogRefreshDependencies = {
  acquireLease: acquireCatalogRefreshLease,
  listAccounts: listEligibleCatalogAccounts,
  createClient: getClientForPrintifyAccount,
  reserveBudget: reserveCatalogBudget,
  markAccountUsed: markCatalogAccountUsed,
  readSnapshot: readCatalogSnapshot,
  replaceSnapshot: replaceCatalogSnapshot,
};

export async function refreshCatalogSnapshot(
  payload: CatalogRefreshPayload,
  dependencies: CatalogRefreshDependencies = defaultDependencies,
  redis?: CatalogRedis,
): Promise<CatalogReadResult> {
  const lease = await dependencies.acquireLease({
    blueprintId: payload.blueprintId,
    printProviderId: payload.printProviderId,
    redis,
  });

  if (!lease) {
    const existing = await dependencies.readSnapshot({
      blueprintId: payload.blueprintId,
      printProviderId: payload.printProviderId,
      includeOutOfStock: payload.includeOutOfStock,
    });
    if (existing) return toReadResult(existing, "stale");
    throw new CatalogUnavailableError(null);
  }

  try {
    const accountIds = await dependencies.listAccounts({
      tenantId: payload.tenantId,
      preferredAccountId: payload.preferredAccountId,
      redis,
    });
    let retryAt: Date | null = null;

    for (const accountId of accountIds.slice(0, 2)) {
      const budget = await dependencies.reserveBudget({ accountId, redis });
      if (!budget.allowed) {
        retryAt = earlierDate(retryAt, budget.retryAt);
        continue;
      }

      let context: Awaited<ReturnType<typeof getClientForPrintifyAccount>> | null = null;
      try {
        context = await dependencies.createClient({
          accountId,
          tenantId: payload.tenantId,
        });
        const result = await context.client.getBlueprintVariants(
          payload.blueprintId,
          payload.printProviderId,
          { includeOutOfStock: payload.includeOutOfStock },
        );
        const snapshot = await dependencies.replaceSnapshot({
          blueprintId: payload.blueprintId,
          printProviderId: payload.printProviderId,
          includeOutOfStock: payload.includeOutOfStock,
          variants: result.variants,
          sourceAccountId: accountId,
        });
        await dependencies.markAccountUsed(accountId, Date.now(), redis);
        return toReadResult(snapshot, "fresh");
      } catch (error) {
        if (error instanceof PrintifyRateLimitError) {
          retryAt = earlierDate(
            retryAt,
            error.retryAfterMs === null ? null : new Date(Date.now() + error.retryAfterMs),
          );
          continue;
        }
        if (isAccountFailoverError(error)) continue;
        throw error;
      } finally {
        context?.close();
      }
    }

    throw new CatalogUnavailableError(retryAt);
  } finally {
    await lease.release();
  }
}

function toReadResult(
  snapshot: { variants: CatalogSnapshotVariant[]; fetchedAt: Date; snapshotHash: string },
  freshness: CatalogReadResult["freshness"],
): CatalogReadResult {
  return {
    variants: snapshot.variants,
    fetchedAt: snapshot.fetchedAt,
    snapshotHash: snapshot.snapshotHash || hashCatalogVariants(snapshot.variants),
    freshness,
  };
}

function earlierDate(current: Date | null, candidate: Date | null): Date | null {
  if (!candidate) return current;
  if (!current || candidate.getTime() < current.getTime()) return candidate;
  return current;
}

function isAccountFailoverError(error: unknown): boolean {
  return (
    error instanceof PrintifyAuthenticationError ||
    error instanceof PrintifyPermissionError ||
    (error instanceof TypeError && error.message === "fetch failed")
  );
}
