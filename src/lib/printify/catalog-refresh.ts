import { getClientForPrintifyAccount } from "./account";
import { listEligibleCatalogAccounts } from "./catalog-account-pool";
import {
  acquireCatalogRefreshLease,
  type CatalogRedis,
  markCatalogAccountUsed,
  reserveCatalogBudget,
} from "./catalog-coordination";
import { recordCatalogEvent } from "./catalog-observability";
import {
  hashCatalogVariants,
  readCatalogSnapshot,
  replaceCatalogSnapshot,
} from "./catalog-snapshot";
import {
  type CatalogReadResult,
  type CatalogRefreshPayload,
  type CatalogSnapshotVariant,
  CatalogUnavailableError,
} from "./catalog-types";
import {
  PrintifyAuthenticationError,
  PrintifyPermissionError,
  PrintifyRateLimitError,
  PrintifyServerError,
} from "./client";

type CatalogAccountClient = {
  client: {
    getBlueprintVariants: (
      blueprintId: number,
      printProviderId: number,
      options?: { includeOutOfStock?: boolean },
    ) => Promise<{ variants: CatalogSnapshotVariant[] }>;
  };
  close: () => void;
};

type CatalogAccountClientFactory = (input: {
  accountId: string;
  tenantId: string;
}) => Promise<CatalogAccountClient>;

export interface CatalogRefreshDependencies {
  acquireLease: typeof acquireCatalogRefreshLease;
  listAccounts: typeof listEligibleCatalogAccounts;
  createClient: CatalogAccountClientFactory;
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

    for (const [accountIndex, accountId] of accountIds.slice(0, 2).entries()) {
      const budget = await dependencies.reserveBudget({ accountId, redis });
      if (!budget.allowed) {
        recordCatalogEvent({
          type: "budget.denied",
          blueprintId: payload.blueprintId,
          printProviderId: payload.printProviderId,
          accountId,
          retryAfterMs: budget.retryAt ? Math.max(0, budget.retryAt.getTime() - Date.now()) : null,
        });
        retryAt = earlierDate(retryAt, budget.retryAt);
        continue;
      }

      let context: CatalogAccountClient | null = null;
      try {
        const createdContext = await dependencies.createClient({
          accountId,
          tenantId: payload.tenantId,
        });
        context = createdContext;
        const result = await createdContext.client.getBlueprintVariants(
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
        recordCatalogEvent({
          type: "refresh.success",
          blueprintId: payload.blueprintId,
          printProviderId: payload.printProviderId,
          accountId,
        });
        return toReadResult(snapshot, "fresh");
      } catch (error) {
        if (error instanceof PrintifyRateLimitError) {
          recordCatalogEvent({
            type: "provider.rate_limited",
            blueprintId: payload.blueprintId,
            printProviderId: payload.printProviderId,
            accountId,
            retryAfterMs: error.retryAfterMs,
          });
          retryAt = earlierDate(
            retryAt,
            error.retryAfterMs === null ? null : new Date(Date.now() + error.retryAfterMs),
          );
          if (accountIndex === 0 && accountIds.length > 1) {
            recordCatalogEvent({
              type: "refresh.failover",
              blueprintId: payload.blueprintId,
              printProviderId: payload.printProviderId,
              accountId,
              retryAfterMs: error.retryAfterMs,
              reason: "rate_limited",
            });
          }
          continue;
        }
        if (isAccountFailoverError(error)) {
          if (accountIndex === 0 && accountIds.length > 1) {
            recordCatalogEvent({
              type: "refresh.failover",
              blueprintId: payload.blueprintId,
              printProviderId: payload.printProviderId,
              accountId,
              reason:
                error instanceof PrintifyServerError
                  ? "provider_unavailable"
                  : "account_unavailable",
            });
          }
          continue;
        }
        recordCatalogEvent({
          type: "refresh.failure",
          blueprintId: payload.blueprintId,
          printProviderId: payload.printProviderId,
          accountId,
          reason: "non_failover_error",
        });
        throw error;
      } finally {
        context?.close();
      }
    }

    recordCatalogEvent({
      type: "refresh.failure",
      blueprintId: payload.blueprintId,
      printProviderId: payload.printProviderId,
      retryAfterMs: retryAt ? Math.max(0, retryAt.getTime() - Date.now()) : null,
      reason: "all_accounts_unavailable",
    });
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
    error instanceof PrintifyServerError ||
    (error instanceof TypeError && error.message === "fetch failed")
  );
}
