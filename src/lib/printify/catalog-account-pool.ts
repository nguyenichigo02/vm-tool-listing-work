import { prisma } from "@/lib/db";
import {
  catalogAccountLastUsedKey,
  readCatalogAccountCooldown,
  readCatalogAccountLastUsed,
  type CatalogRedis,
} from "./catalog-coordination";

export interface CatalogAccountOrderCandidate {
  id: string;
  lastUsedAt: number | null;
}

export function orderCatalogAccounts(
  accounts: CatalogAccountOrderCandidate[],
  preferredAccountId: string | null,
): CatalogAccountOrderCandidate[] {
  return [...accounts].sort((left, right) => {
    if (left.id === preferredAccountId && right.id !== preferredAccountId) return -1;
    if (right.id === preferredAccountId && left.id !== preferredAccountId) return 1;
    return (left.lastUsedAt ?? 0) - (right.lastUsedAt ?? 0) || left.id.localeCompare(right.id);
  });
}

export async function listEligibleCatalogAccounts(input: {
  tenantId: string;
  preferredAccountId: string | null;
  redis?: CatalogRedis;
}): Promise<string[]> {
  const accounts = await prisma.printifyAccount.findMany({
    where: {
      tenantId: input.tenantId,
      status: "ACTIVE",
      shops: { some: { disconnected: false } },
    },
    select: { id: true },
  });

  const candidates = await Promise.all(
    accounts.map(async (account) => {
      const [cooldown, lastUsedAt] = await Promise.all([
        readCatalogAccountCooldown(account.id, input.redis),
        readCatalogAccountLastUsed(account.id, input.redis),
      ]);
      if (cooldown.generalTtlMs > 0 || cooldown.catalogTtlMs > 0) return null;
      return { id: account.id, lastUsedAt };
    }),
  );

  return orderCatalogAccounts(
    candidates.filter((candidate): candidate is CatalogAccountOrderCandidate => candidate !== null),
    input.preferredAccountId,
  ).map((candidate) => candidate.id);
}

export function catalogAccountLastUsedKeyForTests(accountId: string): string {
  return catalogAccountLastUsedKey(accountId);
}
