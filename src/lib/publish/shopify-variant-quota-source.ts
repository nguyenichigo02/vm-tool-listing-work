import type { Prisma } from "@prisma/client";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { ShopifyClient } from "@/lib/shopify/client";
import {
  planVariantPublishSlot,
  SHOPIFY_DAILY_VARIANT_BUDGET,
  SHOPIFY_VARIANT_QUOTA_STORE_THRESHOLD,
  SHOPIFY_VARIANT_QUOTA_WINDOW_MS,
  VARIANT_QUOTA_SCHEDULED_REASON,
  type VariantEvent,
  type VariantQuotaView,
} from "./shopify-variant-quota";

type GraphqlClient = Pick<ShopifyClient, "graphql">;
type QuotaDb = Pick<Prisma.TransactionClient, "publishJob">;

export type StoreVariantQuotaSnapshot = {
  applies: boolean;
  checkFailed: boolean;
  totalVariants: number | null;
  creations: VariantEvent[];
};

const TOTAL_CACHE_TTL_MS = 10 * 60_000;
const CREATIONS_CACHE_TTL_MS = 15_000;
const CREATION_LOOKBACK_MS = 2 * SHOPIFY_VARIANT_QUOTA_WINDOW_MS;
const totalCache = new Map<string, { value: number; expiresAt: number }>();
const creationsCache = new Map<string, { value: VariantEvent[]; expiresAt: number }>();

export function invalidateStoreVariantQuotaCache(storeId: string): void {
  creationsCache.delete(storeId);
}

const PRODUCTS_CREATED_SINCE_QUERY = `
  query VariantQuotaProducts($after: String, $query: String!) {
    products(first: 250, after: $after, query: $query, sortKey: CREATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes { createdAt variantsCount { count } }
    }
  }
`;

export async function fetchShopifyVariantTotal(client: GraphqlClient): Promise<number> {
  const data = await client.graphql<{
    productVariantsCount: { count: number; precision?: string };
  }>(`query VariantQuotaTotal { productVariantsCount(limit: null) { count precision } }`);
  const count = data.productVariantsCount?.count;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("Shopify returned an invalid product variant count");
  }
  return count;
}

export async function fetchShopifyVariantCreations(
  client: GraphqlClient,
  since: Date,
): Promise<VariantEvent[]> {
  const events: VariantEvent[] = [];
  let after: string | null = null;

  do {
    const data: {
      products: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{ createdAt: string; variantsCount: { count: number } }>;
      };
    } = await client.graphql(PRODUCTS_CREATED_SINCE_QUERY, {
      after,
      query: `created_at:>='${since.toISOString()}'`,
    });

    for (const node of data.products.nodes) {
      const at = new Date(node.createdAt);
      const variants = node.variantsCount?.count;
      if (!Number.isFinite(at.getTime()) || !Number.isSafeInteger(variants) || variants < 0) {
        throw new Error("Shopify returned invalid product creation data");
      }
      events.push({ at, variants });
    }

    if (data.products.pageInfo.hasNextPage && !data.products.pageInfo.endCursor) {
      throw new Error("Shopify product pagination did not return an end cursor");
    }
    after = data.products.pageInfo.hasNextPage ? data.products.pageInfo.endCursor : null;
  } while (after);

  return events;
}

function readSelectedVariantCount(progressData: Prisma.JsonValue | null): number {
  if (!progressData || typeof progressData !== "object" || Array.isArray(progressData)) return 0;
  const count = Number((progressData as Prisma.JsonObject).selectedVariantCount);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

export async function loadStoreVariantReservations(
  db: QuotaDb,
  storeId: string,
): Promise<{ inFlightVariants: number; scheduled: VariantEvent[] }> {
  const jobs = await db.publishJob.findMany({
    where: {
      stage: "PRINTIFY",
      listing: { storeId, shopifyProductId: null },
      attempt: { status: { in: ["PENDING", "RUNNING"] } },
    },
    select: { reasonCode: true, nextRetryAt: true, progressData: true },
  });
  let inFlightVariants = 0;
  const scheduled: VariantEvent[] = [];

  for (const job of jobs) {
    const variants = readSelectedVariantCount(job.progressData);
    if (variants === 0) continue;
    if (job.reasonCode === VARIANT_QUOTA_SCHEDULED_REASON && job.nextRetryAt) {
      scheduled.push({ at: job.nextRetryAt, variants });
    } else {
      inFlightVariants += variants;
    }
  }

  return { inFlightVariants, scheduled };
}

async function readCached<T>(
  cache: Map<string, { value: T; expiresAt: number }>,
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  const value = await load();
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

export async function loadStoreVariantQuotaSnapshot(
  storeId: string,
  now: Date,
  options?: { forceRefresh?: boolean },
): Promise<StoreVariantQuotaSnapshot> {
  try {
    const [store, credentials] = await Promise.all([
      prisma.store.findUnique({ where: { id: storeId }, select: { shopifyDomain: true } }),
      prisma.storeCredentials.findUnique({
        where: { storeId },
        select: { shopifyTokenEncrypted: true },
      }),
    ]);
    if (!store?.shopifyDomain || !credentials?.shopifyTokenEncrypted) {
      throw new Error("Shopify credentials missing");
    }

    const client = new ShopifyClient(
      store.shopifyDomain,
      decrypt(credentials.shopifyTokenEncrypted),
    );
    if (options?.forceRefresh) {
      creationsCache.delete(storeId);
    }
    const totalVariants = await readCached(totalCache, storeId, TOTAL_CACHE_TTL_MS, () =>
      fetchShopifyVariantTotal(client),
    );
    if (totalVariants < SHOPIFY_VARIANT_QUOTA_STORE_THRESHOLD) {
      return { applies: false, checkFailed: false, totalVariants, creations: [] };
    }

    const creations = await readCached(creationsCache, storeId, CREATIONS_CACHE_TTL_MS, () =>
      fetchShopifyVariantCreations(client, new Date(now.getTime() - CREATION_LOOKBACK_MS)),
    );
    return { applies: true, checkFailed: false, totalVariants, creations };
  } catch (error) {
    console.warn("[VariantQuota] Shopify quota check failed; allowing publish", {
      storeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { applies: false, checkFailed: true, totalVariants: null, creations: [] };
  }
}

export async function evaluateStoreVariantQuota(input: {
  db: QuotaDb;
  storeId: string;
  needed: number;
  now: Date;
  snapshot: StoreVariantQuotaSnapshot;
}): Promise<VariantQuotaView> {
  const base = {
    applies: input.snapshot.applies,
    checkFailed: input.snapshot.checkFailed,
    totalVariants: input.snapshot.totalVariants,
    budget: SHOPIFY_DAILY_VARIANT_BUDGET,
    needed: input.needed,
  };

  if (!input.snapshot.applies) {
    return {
      ...base,
      used: 0,
      remaining: SHOPIFY_DAILY_VARIANT_BUDGET,
      resetAt: null,
      decision: "NOW",
      scheduledFor: null,
    };
  }

  const reservations = await loadStoreVariantReservations(input.db, input.storeId);
  const plan = planVariantPublishSlot({
    now: input.now,
    needed: input.needed,
    creations: input.snapshot.creations,
    inFlightVariants: reservations.inFlightVariants,
    scheduled: reservations.scheduled,
  });

  return {
    ...base,
    used: plan.used,
    remaining: plan.remaining,
    resetAt: plan.resetAt?.toISOString() ?? null,
    decision: plan.decision,
    scheduledFor: plan.scheduledFor?.toISOString() ?? null,
  };
}
