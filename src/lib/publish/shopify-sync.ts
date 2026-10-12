import { type PrintifyProductResponse, PrintifyRateLimitError } from "@/lib/printify/client";
import type { EnabledPrintifyVariantMatrixRow } from "@/lib/printify/product-matrix";
import { PrintifyCooldownActiveError } from "@/lib/printify/request-gate";
import type { ShopifyClient, ShopifyGraphqlCost, ShopifyGraphqlResult } from "@/lib/shopify/client";
import { ShopifyApiError } from "@/lib/shopify/client";

export type ShopifyVariantCandidate = {
  id: string;
  sku: string | null;
  selectedOptions: Array<{ name: string; value: string }>;
  product: {
    id: string;
    title: string;
    handle?: string | null;
    createdAt?: string | null;
    updatedAt?: string | null;
  };
};

export type ShopifySyncMatch = {
  shopifyProductId: string;
  variantsBySku: Map<
    string,
    {
      shopifyVariantId: string;
      selectedOptions: Array<{ name: string; value: string }>;
    }
  >;
};

export type ShopifySyncDiscoveryMode = "none" | "existing_id" | "external_id" | "targeted_sku";

export type ShopifySyncPollSnapshot = {
  elapsedMs: number;
  externalCount: number;
  candidateCount: number;
  bestOverlap: number;
  bestCandidate: {
    shopifyProductId: string;
    title: string;
    updatedAt: string | null;
    matchedSkuCount: number;
  } | null;
  shopifyDiscoveryMode: ShopifySyncDiscoveryMode;
  shopifyRequestCount: number;
  targetedSearchCount: number;
  externalValidationCount: number;
  lastTargetedSearchAt: string | null;
  nextTargetedSearchAt: string | null;
  requestedQueryCost: number | null;
  currentlyAvailable: number | null;
  throttleBackoffMs: number;
};

export function selectSentinelSku(printifyRows: EnabledPrintifyVariantMatrixRow[]): string | null {
  for (const row of printifyRows) {
    const sku = row.sku.trim();
    if (sku) return sku;
  }
  return null;
}

export function buildTargetedVariantSearchQuery(sku: string, syncWindowStartedAt: string): string {
  const escapedSku = sku.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const escapedSyncWindow = syncWindowStartedAt.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `sku:"${escapedSku}" AND updated_at:>='${escapedSyncWindow}'`;
}

export function computeTargetedSearchJitterMs(listingId: string): number {
  let hash = 2_166_136_261;
  for (const character of listingId) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) % 10_001;
}

export function isTargetedSearchDue(
  nowMs: number,
  startedAtMs: number,
  lastSearchAtMs: number | null,
  jitterMs: number,
  intervalMs = 60_000,
): boolean {
  if (nowMs - startedAtMs < intervalMs + jitterMs) return false;
  if (lastSearchAtMs !== null && nowMs - lastSearchAtMs < intervalMs) return false;
  return true;
}

export function computeThrottleBackoffMs(cost: ShopifyGraphqlCost | null | undefined): number {
  if (!cost) return 0;
  const { requestedQueryCost } = cost;
  const { currentlyAvailable, restoreRate } = cost.throttleStatus;
  const missingCapacity = Math.max(0, requestedQueryCost - currentlyAvailable);
  if (missingCapacity === 0) return 0;
  if (restoreRate <= 0) return 120_000;
  const refillMs = Math.ceil((missingCapacity / restoreRate) * 1_000);
  return Math.min(120_000, Math.max(15_000, refillMs));
}

type ShopifyProductVariantsResponse = {
  productVariants: {
    nodes: ShopifyVariantCandidate[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
};

const PRODUCT_VARIANTS_FOR_PRINTIFY_SYNC_QUERY = `
  query ProductVariantsForPrintifySync($first: Int!, $after: String, $query: String!) {
    productVariants(first: $first, after: $after, query: $query) {
      nodes {
        id
        sku
        selectedOptions { name value }
        product {
          id
          title
          handle
          createdAt
          updatedAt
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

type ShopifyTargetedProductCandidate = ShopifyVariantCandidate["product"];

type ShopifyProductsForPrintifySyncResponse = {
  products: {
    nodes: ShopifyTargetedProductCandidate[];
  };
};

const PRODUCTS_FOR_PRINTIFY_SYNC_QUERY = `
  query ProductsForPrintifySync($first: Int!, $query: String!) {
    products(first: $first, query: $query, sortKey: UPDATED_AT, reverse: true) {
      nodes {
        id
        title
        handle
        createdAt
        updatedAt
      }
    }
  }
`;

type ShopifyProductByIdResponse = {
  product: {
    id: string;
    title: string;
    handle?: string | null;
    createdAt?: string | null;
    updatedAt?: string | null;
    variants: {
      nodes: Array<{
        id: string;
        sku: string | null;
        selectedOptions: Array<{ name: string; value: string }>;
      }>;
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
};

export class ShopifySyncTimeoutError extends Error {
  constructor(timeoutMs: number, detail?: string) {
    super(
      `Timed out waiting ${timeoutMs}ms for Shopify product sync${detail ? `: ${detail}` : ""}`,
    );
    this.name = "ShopifySyncTimeoutError";
  }
}

export function selectShopifyProductCandidate(
  printifyRows: EnabledPrintifyVariantMatrixRow[],
  candidates: ShopifyVariantCandidate[],
): ShopifySyncMatch | null {
  const expectedSkuValues = printifyRows.map((row) => row.sku.trim());
  if (expectedSkuValues.some((sku) => !sku)) return null;
  const expectedSkus = new Set(expectedSkuValues);
  if (expectedSkus.size === 0 || expectedSkus.size !== expectedSkuValues.length) return null;

  const byProduct = new Map<string, ShopifyVariantCandidate[]>();
  for (const candidate of candidates) {
    const group = byProduct.get(candidate.product.id) ?? [];
    group.push(candidate);
    byProduct.set(candidate.product.id, group);
  }

  const sortedGroups = [...byProduct.values()].sort((a, b) =>
    (b[0]?.product.updatedAt ?? "").localeCompare(a[0]?.product.updatedAt ?? ""),
  );

  for (const group of sortedGroups) {
    const variantsBySku = new Map<
      string,
      { shopifyVariantId: string; selectedOptions: Array<{ name: string; value: string }> }
    >();
    let invalid = false;

    for (const variant of group) {
      const sku = variant.sku?.trim();
      if (!sku) {
        invalid = true;
        break;
      }
      if (variantsBySku.has(sku)) {
        invalid = true;
        break;
      }
      variantsBySku.set(sku, {
        shopifyVariantId: variant.id,
        selectedOptions: variant.selectedOptions,
      });
    }

    if (invalid) continue;
    if (!sameSkuSet(expectedSkus, new Set(variantsBySku.keys()))) continue;
    return { shopifyProductId: group[0].product.id, variantsBySku };
  }

  return null;
}

export async function fetchRecentShopifyVariantCandidates(input: {
  client: Pick<ShopifyClient, "graphql">;
  updatedAfterIso: string;
  title?: string;
  maxPages?: number;
  useUpdatedAfterFilter?: boolean;
}): Promise<ShopifyVariantCandidate[]> {
  const out: ShopifyVariantCandidate[] = [];
  const maxPages = input.maxPages ?? 5;
  const queryText =
    input.useUpdatedAfterFilter === false ? "" : `updated_at:>${input.updatedAfterIso}`;
  let after: string | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const data: ShopifyProductVariantsResponse =
      await input.client.graphql<ShopifyProductVariantsResponse>(
        PRODUCT_VARIANTS_FOR_PRINTIFY_SYNC_QUERY,
        {
          first: 100,
          after,
          query: queryText,
        },
      );

    out.push(...data.productVariants.nodes);
    if (!data.productVariants.pageInfo.hasNextPage) break;
    after = data.productVariants.pageInfo.endCursor;
    if (!after) break;
  }

  return out;
}

export async function fetchTargetedShopifyProductCandidates(input: {
  client: Pick<ShopifyClient, "graphqlWithMetadata">;
  sentinelSku: string;
  syncWindowStartedAt: string;
  listingTitle?: string;
}): Promise<{
  products: ShopifyTargetedProductCandidate[];
  cost: ShopifyGraphqlCost | null;
}> {
  const sentinelSku = input.sentinelSku.trim();
  if (!sentinelSku) return { products: [], cost: null };

  const result = await input.client.graphqlWithMetadata<ShopifyProductsForPrintifySyncResponse>(
    PRODUCTS_FOR_PRINTIFY_SYNC_QUERY,
    {
      first: 3,
      query: buildTargetedVariantSearchQuery(sentinelSku, input.syncWindowStartedAt),
    },
  );

  const productsById = new Map<string, ShopifyTargetedProductCandidate>();
  for (const product of result.data.products.nodes) {
    if (!productsById.has(product.id)) productsById.set(product.id, product);
  }

  const products = [...productsById.values()].slice(0, 3).sort((left, right) => {
    const leftTitleMatch = input.listingTitle && left.title === input.listingTitle;
    const rightTitleMatch = input.listingTitle && right.title === input.listingTitle;
    if (leftTitleMatch !== rightTitleMatch) return leftTitleMatch ? -1 : 1;
    return (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
  });

  return {
    products,
    cost: result.cost,
  };
}

export async function waitForShopifyProductSync(input: {
  printifyRows: EnabledPrintifyVariantMatrixRow[];
  updatedAfterIso: string;
  timeoutMs: number;
  intervalMs: number;
  title?: string;
  client?: Pick<ShopifyClient, "graphql">;
  fetchCandidates?: () => Promise<ShopifyVariantCandidate[]>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ShopifySyncMatch> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();

  while (now() - startedAt <= input.timeoutMs) {
    const candidates = input.fetchCandidates
      ? await input.fetchCandidates()
      : await fetchRecentShopifyVariantCandidates({
          client: requiredClient(input.client),
          updatedAfterIso: input.updatedAfterIso,
          title: input.title,
        });
    const match = selectShopifyProductCandidate(input.printifyRows, candidates);
    if (match) return match;
    await sleep(input.intervalMs);
  }

  throw new ShopifySyncTimeoutError(input.timeoutMs);
}

export async function waitForPrintifyShopifySync(input: {
  draftId?: string;
  listingId: string;
  publishAttemptId?: string | null;
  printifyRows: EnabledPrintifyVariantMatrixRow[];
  printifyShopId: number;
  printifyProductId: string;
  existingShopifyProductId?: string | null;
  printifyClient: {
    getProduct: (shopId: number, productId: string) => Promise<PrintifyProductResponse>;
  };
  shopifyClient: Pick<ShopifyClient, "graphql" | "graphqlWithMetadata">;
  syncWindowStartedAt: string;
  timeoutMs: number;
  intervalMs: number;
  title?: string;
  targetedSearchIntervalMs?: number;
  externalValidationIntervalMs?: number;
  singleAttempt?: boolean;
  /** A failed read must never authorize a manual publish write. */
  strictDiscovery?: boolean;
  log?: (message: string, data?: Record<string, unknown>) => void;
  onPoll?: (snapshot: ShopifySyncPollSnapshot) => Promise<void> | void;
  onShopifyProductFound?: (product: {
    shopifyProductId: string;
    source: "db_existing" | "printify_external" | "sku_search";
  }) => Promise<void> | void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ShopifySyncMatch> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();
  const wallClockStartedAt = Date.now();
  const targetedSearchIntervalMs = input.targetedSearchIntervalMs ?? 60_000;
  const externalValidationIntervalMs = input.externalValidationIntervalMs ?? 15_000;
  const jitterMs = computeTargetedSearchJitterMs(input.listingId);
  let lastExternalCount = 0;
  let lastExternalIdsKey: string | null = null;
  let lastCandidateCount = 0;
  let lastBestOverlap = 0;
  let lastBestCandidate: ShopifySyncPollSnapshot["bestCandidate"] = null;
  let notifiedShopifyProductId: string | null = null;
  let shopifyDiscoveryMode: ShopifySyncDiscoveryMode = "none";
  let shopifyRequestCount = 0;
  let targetedSearchCount = 0;
  let externalValidationCount = 0;
  let lastTargetedSearchAtMs: number | null = null;
  let targetedBackoffUntilMs = 0;
  let requestedQueryCost: number | null = null;
  let currentlyAvailable: number | null = null;
  let lastPrintifyReadbackKey: string | null = null;
  let lastPrintifyReadbackLogAtMs: number | null = null;
  const lastExternalValidationAt = new Map<string, number>();

  const trackedShopifyClient: Pick<ShopifyClient, "graphql" | "graphqlWithMetadata"> = {
    graphql: async <T>(query: string, variables?: Record<string, unknown>) => {
      shopifyRequestCount += 1;
      return input.shopifyClient.graphql<T>(query, variables);
    },
    graphqlWithMetadata: async <T>(
      query: string,
      variables?: Record<string, unknown>,
    ): Promise<ShopifyGraphqlResult<T>> => {
      shopifyRequestCount += 1;
      return input.shopifyClient.graphqlWithMetadata<T>(query, variables);
    },
  };

  const recordCost = (cost: ShopifyGraphqlCost | null | undefined) => {
    requestedQueryCost = cost?.requestedQueryCost ?? null;
    currentlyAvailable = cost?.throttleStatus.currentlyAvailable ?? null;
  };

  const applyThrottleBackoff = (error: ShopifyApiError) => {
    recordCost(error.cost);
    const delayMs = computeThrottleBackoffMs(error.cost) || 15_000;
    targetedBackoffUntilMs = Math.max(targetedBackoffUntilMs, now() + delayMs);
    input.log?.("[PublishWorker] Shopify throttle backoff applied", {
      printifyProductId: input.printifyProductId,
      requestedQueryCost: error.cost?.requestedQueryCost ?? null,
      currentlyAvailable: error.cost?.throttleStatus.currentlyAvailable ?? null,
      restoreRate: error.cost?.throttleStatus.restoreRate ?? null,
      throttleBackoffMs: delayMs,
    });
  };

  const toPollIso = (elapsedMs: number) =>
    new Date(wallClockStartedAt + Math.max(0, elapsedMs)).toISOString();

  const nextTargetedSearchAt = () => {
    const firstDueAt = startedAt + targetedSearchIntervalMs + jitterMs;
    const intervalDueAt =
      lastTargetedSearchAtMs === null
        ? firstDueAt
        : lastTargetedSearchAtMs + targetedSearchIntervalMs;
    const nextDueAt = Math.max(intervalDueAt, targetedBackoffUntilMs);
    return selectSentinelSku(input.printifyRows) ? toPollIso(nextDueAt - startedAt) : null;
  };

  const validateShopifyProduct = async (
    productId: string,
    source: "db_existing" | "printify_external",
  ): Promise<ShopifySyncMatch | null> => {
    const currentTime = now();
    const previousValidationAt = lastExternalValidationAt.get(productId);
    if (
      previousValidationAt !== undefined &&
      currentTime - previousValidationAt < externalValidationIntervalMs
    ) {
      return null;
    }

    lastExternalValidationAt.set(productId, currentTime);
    externalValidationCount += 1;
    shopifyDiscoveryMode = source === "db_existing" ? "existing_id" : "external_id";
    const product = await fetchShopifyProductById(trackedShopifyClient, productId);
    if (!product) return null;

    const match = selectShopifyProductCandidate(
      input.printifyRows,
      productVariantsToCandidates(product),
    );
    if (!match) return null;

    if (match.shopifyProductId !== notifiedShopifyProductId) {
      await input.onShopifyProductFound?.({
        shopifyProductId: match.shopifyProductId,
        source,
      });
      notifiedShopifyProductId = match.shopifyProductId;
    }

    return match;
  };

  while (input.singleAttempt || now() - startedAt <= input.timeoutMs) {
    shopifyDiscoveryMode = "none";
    try {
      if (input.existingShopifyProductId) {
        const syncMatch = await validateShopifyProduct(
          input.existingShopifyProductId,
          "db_existing",
        );
        if (syncMatch) {
          input.log?.("[PublishWorker] Shopify sync matched existing DB product id", {
            printifyProductId: input.printifyProductId,
            shopifyProductId: syncMatch.shopifyProductId,
          });
          return syncMatch;
        }
      }

      const printifyProduct = await input.printifyClient.getProduct(
        input.printifyShopId,
        input.printifyProductId,
      );
      const externalIds = extractExternalProductIds(printifyProduct);
      const printifyReadback = {
        isLocked: printifyProduct.is_locked ?? null,
        visible: printifyProduct.visible ?? null,
        externalProductIds: externalIds,
        variantCount: printifyProduct.variants?.length ?? 0,
        enabledVariantCount:
          printifyProduct.variants?.filter((variant) => variant.is_enabled).length ?? 0,
        printAreaCount: printifyProduct.print_areas?.length ?? 0,
      };
      const readbackKey = JSON.stringify(printifyReadback);
      const readbackObservedAt = now();
      if (
        input.log &&
        (readbackKey !== lastPrintifyReadbackKey ||
          lastPrintifyReadbackLogAtMs === null ||
          readbackObservedAt - lastPrintifyReadbackLogAtMs >= 60_000)
      ) {
        input.log("[PublishWorker] Printify product state readback", {
          draftId: input.draftId,
          listingId: input.listingId,
          publishAttemptId: input.publishAttemptId,
          printifyShopId: input.printifyShopId,
          printifyProductId: input.printifyProductId,
          observedAt: new Date().toISOString(),
          elapsedMs: readbackObservedAt - startedAt,
          ...printifyReadback,
        });
        lastPrintifyReadbackKey = readbackKey;
        lastPrintifyReadbackLogAtMs = readbackObservedAt;
      }
      lastExternalCount = externalIds.length;
      const externalIdsKey = externalIds.join(",");
      if (externalIdsKey !== lastExternalIdsKey) {
        if (lastExternalIdsKey !== null || externalIds.length > 0) {
          input.log?.("[PublishWorker] Shopify external IDs changed", {
            printifyProductId: input.printifyProductId,
            externalIds,
            externalCount: externalIds.length,
          });
        }
        lastExternalIdsKey = externalIdsKey;
      }

      for (const externalId of externalIds) {
        const productId = toShopifyProductGid(externalId);
        const syncMatch = await validateShopifyProduct(productId, "printify_external");
        if (syncMatch) {
          input.log?.("[PublishWorker] Shopify sync matched by Printify external id", {
            printifyProductId: input.printifyProductId,
            shopifyProductId: syncMatch.shopifyProductId,
            externalCount: externalIds.length,
          });
          return syncMatch;
        }
      }

      const sentinelSku = selectSentinelSku(input.printifyRows);
      if (input.strictDiscovery && !sentinelSku) {
        throw new Error("Cannot safely discover Shopify without an enabled SKU");
      }
      const currentTime = now();
      const targetedSearchDue =
        sentinelSku !== null &&
        currentTime >= targetedBackoffUntilMs &&
        (input.singleAttempt ||
          isTargetedSearchDue(
            currentTime,
            startedAt,
            lastTargetedSearchAtMs,
            jitterMs,
            targetedSearchIntervalMs,
          ));

      if (targetedSearchDue) {
        lastTargetedSearchAtMs = currentTime;
        targetedSearchCount += 1;
        shopifyDiscoveryMode = "targeted_sku";
        input.log?.("[PublishWorker] Shopify sync targeted search", {
          printifyProductId: input.printifyProductId,
          targetedSearchCount,
        });

        try {
          const targeted = await fetchTargetedShopifyProductCandidates({
            client: trackedShopifyClient,
            sentinelSku,
            syncWindowStartedAt: input.syncWindowStartedAt,
            listingTitle: input.title,
          });
          recordCost(targeted.cost);
          lastCandidateCount = targeted.products.length;
          const candidateProductIds = targeted.products.map((product) => product.id);
          const exactMatches: ShopifySyncMatch[] = [];
          const verifiedCandidates: ShopifyVariantCandidate[] = [];
          for (const candidateProductId of candidateProductIds) {
            const product = await fetchShopifyProductById(trackedShopifyClient, candidateProductId);
            if (!product) continue;
            const productCandidates = productVariantsToCandidates(product);
            verifiedCandidates.push(...productCandidates);
            const match = selectShopifyProductCandidate(input.printifyRows, productCandidates);
            if (match) exactMatches.push(match);
          }
          lastBestOverlap = bestSkuOverlap(input.printifyRows, verifiedCandidates);
          lastBestCandidate = summarizeBestCandidate(input.printifyRows, verifiedCandidates);

          if (exactMatches.length === 1) {
            const searchMatch = exactMatches[0];
            if (searchMatch.shopifyProductId !== notifiedShopifyProductId) {
              await input.onShopifyProductFound?.({
                shopifyProductId: searchMatch.shopifyProductId,
                source: "sku_search",
              });
              notifiedShopifyProductId = searchMatch.shopifyProductId;
            }
            input.log?.("[PublishWorker] Shopify sync matched by targeted SKU search", {
              printifyProductId: input.printifyProductId,
              shopifyProductId: searchMatch.shopifyProductId,
              candidateCount: lastCandidateCount,
              bestOverlap: lastBestOverlap,
            });
            return searchMatch;
          }

          if (exactMatches.length > 1) {
            input.log?.("[PublishWorker] Shopify sync targeted candidates are ambiguous", {
              printifyProductId: input.printifyProductId,
              candidateProductIds: exactMatches.map((match) => match.shopifyProductId),
            });
          }
        } catch (err) {
          if (input.strictDiscovery) throw err;
          if (err instanceof ShopifyApiError && err.code === "THROTTLED") {
            applyThrottleBackoff(err);
          }
          input.log?.("[PublishWorker] Shopify targeted search failed; continuing", {
            printifyProductId: input.printifyProductId,
            errorCode: safeShopifyErrorCode(err),
          });
        }
      }

      input.log?.("[PublishWorker] Waiting for Shopify sync", {
        printifyProductId: input.printifyProductId,
        externalCount: lastExternalCount,
        candidateCount: lastCandidateCount,
        bestOverlap: lastBestOverlap,
        bestCandidate: lastBestCandidate,
      });
      await input.onPoll?.({
        elapsedMs: now() - startedAt,
        externalCount: lastExternalCount,
        candidateCount: lastCandidateCount,
        bestOverlap: lastBestOverlap,
        bestCandidate: lastBestCandidate,
        shopifyDiscoveryMode,
        shopifyRequestCount,
        targetedSearchCount,
        externalValidationCount,
        lastTargetedSearchAt:
          lastTargetedSearchAtMs === null ? null : toPollIso(lastTargetedSearchAtMs - startedAt),
        nextTargetedSearchAt: nextTargetedSearchAt(),
        requestedQueryCost,
        currentlyAvailable,
        throttleBackoffMs: Math.max(0, targetedBackoffUntilMs - now()),
      });
    } catch (err) {
      if (input.strictDiscovery) throw err;
      if (err instanceof PrintifyCooldownActiveError || err instanceof PrintifyRateLimitError) {
        throw err;
      }
      if (err instanceof ShopifyApiError && err.code === "THROTTLED") {
        applyThrottleBackoff(err);
      }
      input.log?.("[PublishWorker] Shopify sync poll failed; continuing", {
        printifyProductId: input.printifyProductId,
        errorCode: safeShopifyErrorCode(err),
      });
    }
    if (input.singleAttempt) break;
    await sleep(input.intervalMs);
  }

  throw new ShopifySyncTimeoutError(
    input.timeoutMs,
    `externalCount=${lastExternalCount}, candidateCount=${lastCandidateCount}, bestOverlap=${lastBestOverlap}, shopifyRequestCount=${shopifyRequestCount}, targetedSearchCount=${targetedSearchCount}`,
  );
}

function safeShopifyErrorCode(error: unknown): string {
  if (error instanceof ShopifyApiError) return error.code ?? error.name;
  if (error instanceof Error) return error.name;
  return "UNKNOWN_ERROR";
}

export function extractExternalProductIds(
  product: Pick<PrintifyProductResponse, "external">,
): string[] {
  const entries = Array.isArray(product.external)
    ? product.external
    : product.external
      ? [product.external]
      : [];
  return entries.map((entry) => entry?.id?.trim()).filter((id): id is string => Boolean(id));
}

export function toShopifyProductGid(id: string): string {
  const trimmed = id.trim();
  return trimmed.startsWith("gid://") ? trimmed : `gid://shopify/Product/${trimmed}`;
}

async function fetchShopifyProductById(
  client: Pick<ShopifyClient, "graphql">,
  productId: string,
): Promise<ShopifyProductByIdResponse["product"]> {
  const query = `
    query ProductForPrintifyExternal($id: ID!, $first: Int!, $after: String) {
      product(id: $id) {
        id
        title
        handle
        createdAt
        updatedAt
        variants(first: $first, after: $after) {
          nodes {
            id
            sku
            selectedOptions { name value }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  `;
  const variants: NonNullable<ShopifyProductByIdResponse["product"]>["variants"]["nodes"] = [];
  let productBase: Omit<NonNullable<ShopifyProductByIdResponse["product"]>, "variants"> | null =
    null;
  let after: string | null = null;

  do {
    const data: ShopifyProductByIdResponse = await client.graphql<ShopifyProductByIdResponse>(
      query,
      {
        id: productId,
        first: 100,
        after,
      },
    );
    if (!data.product) return null;
    productBase = {
      id: data.product.id,
      title: data.product.title,
      handle: data.product.handle,
      createdAt: data.product.createdAt,
      updatedAt: data.product.updatedAt,
    };
    variants.push(...data.product.variants.nodes);
    after = data.product.variants.pageInfo.hasNextPage
      ? data.product.variants.pageInfo.endCursor
      : null;
  } while (after);

  return {
    ...productBase,
    variants: {
      nodes: variants,
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
}

function productVariantsToCandidates(
  product: NonNullable<ShopifyProductByIdResponse["product"]>,
): ShopifyVariantCandidate[] {
  return product.variants.nodes.map((variant) => ({
    id: variant.id,
    sku: variant.sku,
    selectedOptions: variant.selectedOptions,
    product: {
      id: product.id,
      title: product.title,
      handle: product.handle,
      createdAt: product.createdAt,
      updatedAt: product.updatedAt,
    },
  }));
}

function bestSkuOverlap(
  printifyRows: EnabledPrintifyVariantMatrixRow[],
  candidates: ShopifyVariantCandidate[],
): number {
  const expectedSkus = new Set(printifyRows.map((row) => row.sku.trim()).filter(Boolean));
  const byProduct = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const sku = candidate.sku?.trim();
    if (!sku) continue;
    const skus = byProduct.get(candidate.product.id) ?? new Set<string>();
    skus.add(sku);
    byProduct.set(candidate.product.id, skus);
  }
  let best = 0;
  for (const skus of byProduct.values()) {
    let overlap = 0;
    for (const sku of skus) if (expectedSkus.has(sku)) overlap += 1;
    if (overlap > best) best = overlap;
  }
  return best;
}

function summarizeBestCandidate(
  printifyRows: EnabledPrintifyVariantMatrixRow[],
  candidates: ShopifyVariantCandidate[],
): ShopifySyncPollSnapshot["bestCandidate"] {
  const expectedSkus = new Set(printifyRows.map((row) => row.sku.trim()).filter(Boolean));
  const byProduct = new Map<
    string,
    {
      id: string;
      title: string;
      updatedAt: string | null;
      skuSet: Set<string>;
    }
  >();

  for (const candidate of candidates) {
    const entry = byProduct.get(candidate.product.id) ?? {
      id: candidate.product.id,
      title: candidate.product.title,
      updatedAt: candidate.product.updatedAt ?? null,
      skuSet: new Set<string>(),
    };
    const sku = candidate.sku?.trim();
    if (sku) entry.skuSet.add(sku);
    if ((candidate.product.updatedAt ?? "") > (entry.updatedAt ?? "")) {
      entry.updatedAt = candidate.product.updatedAt ?? null;
    }
    byProduct.set(candidate.product.id, entry);
  }

  let best: ShopifySyncPollSnapshot["bestCandidate"] = null;
  for (const entry of byProduct.values()) {
    let matchedSkuCount = 0;
    for (const sku of entry.skuSet) {
      if (expectedSkus.has(sku)) matchedSkuCount += 1;
    }
    if (
      !best ||
      matchedSkuCount > best.matchedSkuCount ||
      (matchedSkuCount === best.matchedSkuCount && (entry.updatedAt ?? "") > (best.updatedAt ?? ""))
    ) {
      best = {
        shopifyProductId: entry.id,
        title: entry.title,
        updatedAt: entry.updatedAt,
        matchedSkuCount,
      };
    }
  }
  return best;
}

function sameSkuSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function requiredClient(
  client: Pick<ShopifyClient, "graphql"> | undefined,
): Pick<ShopifyClient, "graphql"> {
  if (!client) throw new Error("Shopify client is required when fetchCandidates is not provided");
  return client;
}
