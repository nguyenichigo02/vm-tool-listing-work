import { type Prisma, type SalesTargetPeriodType, SalesTargetScope } from "@prisma/client";

import { prisma } from "@/lib/db";

export type SalesTargetStoreCandidate = {
  id: string;
  name: string;
  shopifyDomain: string;
  shopifyCurrencyCode: string | null;
};

type SalesTargetCredentialCandidate = {
  id: string;
  shopDomain: string;
};

export type SalesTargetOwner = {
  scope: SalesTargetScope;
  scopeKey: string;
  shopId: string | null;
  storeId: string | null;
  label: string;
  currencyCode: string | null;
  currencyConflict?: string[];
};

export type SalesTargetRecord = {
  id: string;
  tenantId: string;
  scope: SalesTargetScope;
  scopeKey: string;
  storeId: string | null;
  periodType: SalesTargetPeriodType;
  periodStart: Date;
  periodEnd: Date;
  currencyCode: string;
  targetAmount: Prisma.Decimal;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SalesTargetOwnerDependencies = {
  listCredentials(input: {
    tenantId: string;
    shopId: string | null;
  }): Promise<SalesTargetCredentialCandidate[]>;
  listStores(input: { tenantId: string; domains: string[] }): Promise<SalesTargetStoreCandidate[]>;
};

type SalesTargetUniqueWhere = {
  tenantId_scopeKey_periodType_periodStart: {
    tenantId: string;
    scopeKey: string;
    periodType: SalesTargetPeriodType;
    periodStart: Date;
  };
};

type SalesTargetCreateData = {
  tenantId: string;
  scope: SalesTargetScope;
  scopeKey: string;
  storeId: string | null;
  periodType: SalesTargetPeriodType;
  periodStart: Date;
  periodEnd: Date;
  currencyCode: string;
  targetAmount: Prisma.Decimal;
  createdBy: string;
  updatedBy: string;
};

type SalesTargetUpdateData = Pick<
  SalesTargetCreateData,
  "periodEnd" | "currencyCode" | "targetAmount" | "updatedBy"
>;

export type SalesTargetStorage = {
  findUnique(input: { where: SalesTargetUniqueWhere }): Promise<SalesTargetRecord | null>;
  upsert(input: {
    where: SalesTargetUniqueWhere;
    create: SalesTargetCreateData;
    update: SalesTargetUpdateData;
  }): Promise<SalesTargetRecord>;
};

export type SalesTargetIdentity = {
  tenantId: string;
  owner: SalesTargetOwner;
  periodType: SalesTargetPeriodType;
  periodStart: Date;
  periodEnd: Date;
};

export type UpsertSalesTargetInput = SalesTargetIdentity & {
  currencyCode: string;
  targetAmount: Prisma.Decimal;
  userId: string;
};

function distinctCurrencies(stores: SalesTargetStoreCandidate[]): string[] {
  return [
    ...new Set(
      stores
        .map((store) => store.shopifyCurrencyCode)
        .filter((value): value is string => Boolean(value)),
    ),
  ].sort();
}

function inferWorkspaceCurrency(
  credentials: SalesTargetCredentialCandidate[],
  stores: SalesTargetStoreCandidate[],
): { currencyCode: string | null; currencyConflict?: string[] } {
  const currencies = distinctCurrencies(stores);
  if (currencies.length > 1) {
    return { currencyCode: null, currencyConflict: currencies };
  }
  if (stores.length !== credentials.length || stores.some((store) => !store.shopifyCurrencyCode)) {
    return { currencyCode: null };
  }
  return { currencyCode: currencies[0] ?? null };
}

export function assertSalesTargetOwnerCurrency(
  owner: SalesTargetOwner,
): asserts owner is SalesTargetOwner & { currencyCode: string } {
  if (owner.currencyConflict?.length) {
    throw new Error(
      `Workspace sales target requires one currency; found multiple currencies: ${owner.currencyConflict.join(", ")}`,
    );
  }
  if (!owner.currencyCode)
    throw new Error("Shopify currency is unavailable for the selected scope");
}

export function salesTargetScopeKey(scope: SalesTargetScope, storeId: string | null): string {
  return scope === SalesTargetScope.WORKSPACE ? "workspace" : `store:${storeId}`;
}

export async function resolveSalesTargetOwner(
  input: { tenantId: string; shopId: string | null },
  dependencies: SalesTargetOwnerDependencies = prismaSalesTargetOwnerDependencies,
): Promise<SalesTargetOwner> {
  const credentials = await dependencies.listCredentials(input);
  if (input.shopId && !credentials.some((credential) => credential.id === input.shopId)) {
    throw new Error("Unknown Triple Whale shop");
  }

  const stores = await dependencies.listStores({
    tenantId: input.tenantId,
    domains: credentials.map((credential) => credential.shopDomain),
  });
  const storesByDomain = new Map(stores.map((store) => [store.shopifyDomain, store]));

  if (!input.shopId) {
    const workspaceCurrency = inferWorkspaceCurrency(credentials, stores);
    return {
      scope: SalesTargetScope.WORKSPACE,
      scopeKey: salesTargetScopeKey(SalesTargetScope.WORKSPACE, null),
      shopId: null,
      storeId: null,
      label: "All shops",
      ...workspaceCurrency,
    };
  }

  const credential = credentials.find((candidate) => candidate.id === input.shopId);
  if (!credential) throw new Error("Unknown Triple Whale shop");
  const store = storesByDomain.get(credential.shopDomain);
  if (!store) throw new Error("Selected Shopify shop is not mapped to a Store");

  return {
    scope: SalesTargetScope.STORE,
    scopeKey: salesTargetScopeKey(SalesTargetScope.STORE, store.id),
    shopId: credential.id,
    storeId: store.id,
    label: store.name,
    currencyCode: store.shopifyCurrencyCode,
  };
}

export function createSalesTargetRepository(input: {
  storage: SalesTargetStorage;
  ownerDependencies: SalesTargetOwnerDependencies;
}) {
  return {
    resolveSalesTargetOwner: (ownerInput: { tenantId: string; shopId: string | null }) =>
      resolveSalesTargetOwner(ownerInput, input.ownerDependencies),
    getSalesTarget: async (identity: Omit<SalesTargetIdentity, "periodEnd">) =>
      input.storage.findUnique({ where: makeUniqueWhere(identity) }),
    upsertSalesTarget: async (targetInput: UpsertSalesTargetInput) => {
      const where = makeUniqueWhere(targetInput);
      return input.storage.upsert({
        where,
        create: {
          tenantId: targetInput.tenantId,
          scope: targetInput.owner.scope,
          scopeKey: targetInput.owner.scopeKey,
          storeId: targetInput.owner.storeId,
          periodType: targetInput.periodType,
          periodStart: targetInput.periodStart,
          periodEnd: targetInput.periodEnd,
          currencyCode: targetInput.currencyCode,
          targetAmount: targetInput.targetAmount,
          createdBy: targetInput.userId,
          updatedBy: targetInput.userId,
        },
        update: {
          periodEnd: targetInput.periodEnd,
          currencyCode: targetInput.currencyCode,
          targetAmount: targetInput.targetAmount,
          updatedBy: targetInput.userId,
        },
      });
    },
  };
}

function makeUniqueWhere(
  identity: Pick<SalesTargetIdentity, "tenantId" | "owner" | "periodType" | "periodStart">,
): SalesTargetUniqueWhere {
  return {
    tenantId_scopeKey_periodType_periodStart: {
      tenantId: identity.tenantId,
      scopeKey: identity.owner.scopeKey,
      periodType: identity.periodType,
      periodStart: identity.periodStart,
    },
  };
}

const prismaStorage: SalesTargetStorage = {
  findUnique: (input) =>
    prisma.salesTarget.findUnique({
      where: input.where,
    } as never) as Promise<SalesTargetRecord | null>,
  upsert: (input) =>
    prisma.salesTarget.upsert({
      where: input.where,
      create: input.create,
      update: input.update,
    } as never) as Promise<SalesTargetRecord>,
};

export const prismaSalesTargetOwnerDependencies: SalesTargetOwnerDependencies = {
  async listCredentials({ tenantId, shopId }) {
    return prisma.tripleWhaleCredential.findMany({
      where: { tenantId, ...(shopId ? { id: shopId } : {}) },
      select: { id: true, shopDomain: true },
      orderBy: { shopDomain: "asc" },
    });
  },
  async listStores({ tenantId, domains }) {
    if (!domains.length) return [];
    return prisma.store.findMany({
      where: { tenantId, shopifyDomain: { in: domains }, deletedAt: null },
      select: {
        id: true,
        name: true,
        shopifyDomain: true,
        shopifyCurrencyCode: true,
      },
    });
  },
};

export const prismaSalesTargetRepository = createSalesTargetRepository({
  storage: prismaStorage,
  ownerDependencies: prismaSalesTargetOwnerDependencies,
});
