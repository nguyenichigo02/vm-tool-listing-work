/**
 * Printify Variant Catalog — Cost Cache via Dummy Product Strategy
 *
 * The Printify Catalog API (/catalog/blueprints/.../variants.json) does NOT
 * return cost, is_available, or sku per variant. Those fields only appear in
 * Shop Product responses (/shops/{id}/products/{id}.json).
 *
 * Strategy (Hybrid):
 *   1. Create a dummy product with ≤100 variants enabled (Printify hard limit),
 *      remaining variants disabled. Read cost data from the response.
 *   2. If any disabled variants are missing cost data, create additional batch
 *      dummy products (≤100 enabled each) to fill the gaps.
 *   3. Merge all cost data, cache in PrintifyVariantCache, delete all dummies.
 */

import { PlacementPosition } from "@prisma/client";
import { prisma } from "@/lib/db";
import { colorToHex } from "./color-hex";
import type { PrintifyClient, PrintifyProductOption, PrintifyProductResponse } from "./client";
import { acquireCommercialRefreshLease } from "./catalog-coordination";
import { recordCatalogEvent } from "./catalog-observability";
import { getCatalogVariants } from "./catalog-service";
import { CatalogUnavailableError, type CatalogReadResult } from "./catalog-types";

// Map Printify API position strings → Prisma PlacementPosition enum values.
// Printify uses "neck", "left_sleeve", "right_sleeve" but our Prisma enum
// uses NECK_LABEL, SLEEVE_LEFT, SLEEVE_RIGHT. Simple .toUpperCase() is wrong.
// Exported so tests can verify the mapping independently.
export const PRINTIFY_POSITION_TO_ENUM: Partial<Record<string, PlacementPosition>> = {
  front: PlacementPosition.FRONT,
  front_dtg: PlacementPosition.FRONT,
  front_dtf: PlacementPosition.FRONT,
  back: PlacementPosition.BACK,
  back_dtg: PlacementPosition.BACK,
  back_dtf: PlacementPosition.BACK,
  neck: PlacementPosition.NECK_LABEL,
  left_sleeve: PlacementPosition.SLEEVE_LEFT,
  right_sleeve: PlacementPosition.SLEEVE_RIGHT,
  hem: PlacementPosition.HEM,
};

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const COMMERCIAL_STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DUMMY_PRODUCT_TITLE_PREFIX = "[INTERNAL_COST_LOOKUP]";

/** Printify hard limit: max 100 variants with is_enabled: true per product */
const MAX_ENABLED_VARIANTS = 100;

/** Delay between batch dummy product creations to avoid overloading Printify */
const BATCH_DELAY_MS = 2000;

const DUMMY_FRONT_POSITION_PRIORITY = ["front_dtg", "front"] as const;

type DummyPrintArea = {
  variant_ids: number[];
  placeholders: Array<{
    position: string;
    images: Array<{
      id: string;
      x: number;
      y: number;
      scale: number;
      angle: number;
    }>;
  }>;
};

/**
 * Build Printify print areas from the raw placeholder positions supported by
 * each catalog variant. Position names are provider-specific, so never
 * translate `front_dtg` (or another front variant) to a hard-coded `front`.
 */
export function buildDummyPrintAreas(
  catalogVariants: Array<Pick<CatalogReadResult["variants"][number], "id" | "placeholders">>,
  imageId: string,
  variantIds: number[] = catalogVariants.map((variant) => variant.id),
): DummyPrintArea[] {
  const variantById = new Map(catalogVariants.map((variant) => [variant.id, variant]));
  const idsByPosition = new Map<string, number[]>();
  const missingPlaceholderIds: number[] = [];

  for (const variantId of variantIds) {
    const placeholders = variantById.get(variantId)?.placeholders ?? [];
    const positions = placeholders
      .map((placeholder) => ({
        raw: placeholder.position.trim(),
        normalized: placeholder.position.trim().toLowerCase(),
      }))
      .filter((position) => position.raw.length > 0);
    const selectedPosition =
      DUMMY_FRONT_POSITION_PRIORITY.map((preferred) =>
        positions.find((position) => position.normalized === preferred),
      ).find((position) => Boolean(position)) ??
      positions.find((position) => position.normalized.startsWith("front")) ??
      positions[0];

    if (!selectedPosition) {
      missingPlaceholderIds.push(variantId);
      continue;
    }

    const ids = idsByPosition.get(selectedPosition.raw) ?? [];
    ids.push(variantId);
    idsByPosition.set(selectedPosition.raw, ids);
  }

  if (missingPlaceholderIds.length > 0) {
    throw new Error(
      `No Printify placeholder found for variant IDs: ${missingPlaceholderIds.join(", ")}`,
    );
  }

  return [...idsByPosition.entries()].map(([position, ids]) => ({
    variant_ids: ids,
    placeholders: [
      {
        position,
        images: [{ id: imageId, x: 0.5, y: 0.5, scale: 0.1, angle: 0 }],
      },
    ],
  }));
}

// ─── Public types ──────────────────────────────────────────────────────────────

export interface CachedVariant {
  variantId: number;
  colorName: string;
  colorHex: string | null;
  size: string;
  sku: string | null;
  costCents: number;
  isAvailable: boolean;
}

export interface VariantCatalogCommercialRow {
  printifyShopId: string;
  blueprintId: number;
  printProviderId: number;
  variantId: number;
  sku: string | null;
  costCents: number;
  isAvailable: boolean;
  fetchedAt: Date;
}

type CatalogLookupInput = Parameters<typeof getCatalogVariants>[0];

export interface VariantCatalogDependencies {
  readCatalog: (input: CatalogLookupInput) => Promise<CatalogReadResult>;
  readCommercialRows: (input: {
    printifyShopId: string;
    blueprintId: number;
    printProviderId: number;
  }) => Promise<VariantCatalogCommercialRow[]>;
  replaceCommercialRows: (input: {
    printifyShopId: string;
    blueprintId: number;
    printProviderId: number;
    rows: VariantCatalogCommercialRow[];
  }) => Promise<void>;
  acquireCommercialLease: typeof acquireCommercialRefreshLease;
}

export interface VariantCatalogSelectionReadOptions {
  /**
   * Allow a caller that is only calculating a preflight result to use the
   * last commercial snapshot while a refresh runs in the background.
   */
  allowStaleCommercialRows?: boolean;
  /**
   * Treat stale or incomplete commercial data as available for an upper-bound
   * selection count. Publishing still revalidates with refreshed data.
   */
  assumeAvailableWhenCommercialCacheStale?: boolean;
}

export interface VariantCatalogSelectionReadResult {
  variants: CachedVariant[];
  commercialCacheFresh: boolean;
  commercialCacheComplete: boolean;
  catalogFreshness: CatalogReadResult["freshness"];
}

const defaultDependencies: VariantCatalogDependencies = {
  readCatalog: getCatalogVariants,
  readCommercialRows: async ({ printifyShopId, blueprintId, printProviderId }) =>
    prisma.printifyShopVariantCache.findMany({
      where: { printifyShopId, blueprintId, printProviderId },
      orderBy: { variantId: "asc" },
    }),
  replaceCommercialRows: async ({ printifyShopId, blueprintId, printProviderId, rows }) => {
    await prisma.printifyShopVariantCache.deleteMany({
      where: { printifyShopId, blueprintId, printProviderId },
    });
    if (rows.length === 0) return;
    await prisma.printifyShopVariantCache.createMany({
      data: rows.map((row) => ({
        printifyShopId: row.printifyShopId,
        blueprintId: row.blueprintId,
        printProviderId: row.printProviderId,
        variantId: row.variantId,
        sku: row.sku,
        costCents: row.costCents,
        isAvailable: row.isAvailable,
        fetchedAt: row.fetchedAt,
      })),
    });
  },
  acquireCommercialLease: acquireCommercialRefreshLease,
};

// ─── Main cache function ───────────────────────────────────────────────────────

/**
 * In-flight lock map: prevents concurrent Printify dummy product creation for
 * the same blueprint+provider pair. Without this, two parallel requests each
 * create a dummy product (~30s each), doubling both time and Printify API load.
 *
 * When a second call arrives while the first is in-flight, it waits for the
 * first's promise and returns the same result.
 */
const inFlightCache = new Map<string, Promise<CachedVariant[]>>();

/** Read exact selection data without creating temporary Printify products. */
export async function readVariantCatalogForSelection(
  input: {
    printifyShopId: string;
    tenantId: string;
    blueprintId: number;
    printProviderId: number;
    preferredAccountId: string | null;
  },
  dependencies: VariantCatalogDependencies = defaultDependencies,
  options: VariantCatalogSelectionReadOptions = {},
): Promise<CachedVariant[]> {
  const result = await readVariantCatalogForSelectionWithStatus(input, dependencies, options);
  return result.variants;
}

export async function readVariantCatalogForSelectionWithStatus(
  input: {
    printifyShopId: string;
    tenantId: string;
    blueprintId: number;
    printProviderId: number;
    preferredAccountId: string | null;
  },
  dependencies: VariantCatalogDependencies = defaultDependencies,
  options: VariantCatalogSelectionReadOptions = {},
): Promise<VariantCatalogSelectionReadResult> {
  const [catalog, commercialRows] = await Promise.all([
    dependencies.readCatalog(catalogInput(input)),
    dependencies.readCommercialRows({
      printifyShopId: input.printifyShopId,
      blueprintId: input.blueprintId,
      printProviderId: input.printProviderId,
    }),
  ]);
  const commercialIds = new Set(commercialRows.map((row) => row.variantId));
  const commercialCacheComplete = catalog.variants.every((variant) =>
    commercialIds.has(variant.id),
  );
  const commercialCacheFresh = isWithinFreshWindow(commercialRows);
  if ((!commercialCacheFresh || !commercialCacheComplete) && !options.allowStaleCommercialRows) {
    throw new Error("Fresh Printify variant availability is unavailable");
  }

  const assumeAvailable =
    options.assumeAvailableWhenCommercialCacheStale &&
    (!commercialCacheFresh || !commercialCacheComplete);
  const rowsForMerge = assumeAvailable
    ? commercialRows.map((row) => ({ ...row, isAvailable: true }))
    : commercialRows;

  return {
    variants: mergeCatalogAndCommercialRows(
      catalog.variants,
      rowsForMerge,
      new Map(),
      Boolean(assumeAvailable),
    ),
    commercialCacheFresh,
    commercialCacheComplete,
    catalogFreshness: catalog.freshness,
  };
}

/**
 * Ensure variant cost cache exists for blueprint+provider.
 * Creates dummy product(s) on Printify to fetch costs, then deletes them.
 *
 * Hybrid strategy:
 *   - First dummy: ≤100 enabled + rest disabled (single API call for most cases)
 *   - If disabled variants lack cost data, creates batch dummies for the gaps
 *
 * Idempotent: if same-shop commercial data is fresh (<24 hours), returns cached data.
 * Concurrent-safe: in-memory lock + Redis shop lease + delete-then-insert.
 */
export async function ensureVariantCostCache(input: {
  client: PrintifyClient;
  printifyShopId: string;
  externalShopId: number;
  tenantId: string;
  blueprintId: number;
  printProviderId: number;
  preferredAccountId: string | null;
  forceRefresh?: boolean;
}, dependencies: VariantCatalogDependencies = defaultDependencies): Promise<CachedVariant[]> {
  const { printifyShopId, blueprintId, printProviderId, forceRefresh } = input;

  // 1. Check cache freshness
  const cached = await dependencies.readCommercialRows({
    printifyShopId,
    blueprintId,
    printProviderId,
  });
  if (!forceRefresh) {
    if (isWithinFreshWindow(cached)) {
      const catalog = await dependencies.readCatalog(catalogInput(input));
      if (commercialRowsCoverCatalog(catalog.variants, cached)) {
        return mergeCatalogAndCommercialRows(catalog.variants, cached);
      }
    }
  }

  // 1b. Concurrent lock — if another request is already building this cache, wait for it
  const lockKey = `${printifyShopId}:${blueprintId}:${printProviderId}`;
  const existing = inFlightCache.get(lockKey);
  if (existing) {
    console.log(`[variant-cache] Waiting for in-flight cache build: ${lockKey}`);
    try {
      return await existing;
    } catch (error) {
      if (!forceRefresh && isWithinStaleWindow(cached)) {
        const catalog = await dependencies.readCatalog(catalogInput(input));
        return mergeCatalogAndCommercialRows(catalog.variants, cached);
      }
      throw error;
    }
  }

  const promise = _buildVariantCostCache(input, dependencies);
  inFlightCache.set(lockKey, promise);

  try {
    try {
      return await promise;
    } catch (error) {
      if (!forceRefresh && isWithinStaleWindow(cached)) {
        const catalog = await dependencies.readCatalog(catalogInput(input));
        console.warn("[variant-cache] Returning stale same-shop commercial rows:", {
          printifyShopId,
          blueprintId,
          printProviderId,
          error: error instanceof Error ? error.message : String(error),
        });
        return mergeCatalogAndCommercialRows(catalog.variants, cached);
      }
      throw error;
    }
  } finally {
    inFlightCache.delete(lockKey);
  }
}

/**
 * Internal: actually builds the variant cost cache via Printify dummy products.
 * Called only by ensureVariantCostCache after lock acquisition.
 */
async function _buildVariantCostCache(input: {
  client: PrintifyClient;
  printifyShopId: string;
  externalShopId: number;
  tenantId: string;
  blueprintId: number;
  printProviderId: number;
  preferredAccountId: string | null;
  forceRefresh?: boolean;
}, dependencies: VariantCatalogDependencies): Promise<CachedVariant[]> {
  const {
    client,
    printifyShopId,
    externalShopId,
    tenantId,
    blueprintId,
    printProviderId,
    preferredAccountId,
    forceRefresh,
  } = input;

  const lease = await dependencies.acquireCommercialLease({
    printifyShopId,
    blueprintId,
    printProviderId,
  });

  if (!lease) {
    const concurrentRows = await dependencies.readCommercialRows({
      printifyShopId,
      blueprintId,
      printProviderId,
    });
    if (concurrentRows.length > 0) {
      const catalog = await dependencies.readCatalog(catalogInput(input));
      if (commercialRowsCoverCatalog(catalog.variants, concurrentRows)) {
        return mergeCatalogAndCommercialRows(catalog.variants, concurrentRows);
      }
    }
    throw new CatalogUnavailableError(null);
  }

  const dummyProductIds: string[] = [];

  try {
    const rowsAfterLock = await dependencies.readCommercialRows({
      printifyShopId,
      blueprintId,
      printProviderId,
    });
    if (!forceRefresh && isWithinFreshWindow(rowsAfterLock)) {
      const catalog = await dependencies.readCatalog(catalogInput(input));
      if (commercialRowsCoverCatalog(catalog.variants, rowsAfterLock)) {
        return mergeCatalogAndCommercialRows(catalog.variants, rowsAfterLock);
      }
    }

    // 2. Fetch catalog variants through the cache-first global service.
    const catalog = await dependencies.readCatalog(catalogInput(input));
    const catalogVariants = catalog.variants;

  // ── Sync print area from placeholders (first variant) ──
  if (catalogVariants.length > 0) {
    const firstVariant = catalogVariants[0];
    if (firstVariant.placeholders?.length) {
      const DPI = 300;
      const PX_TO_MM = 25.4 / DPI;

      let synced = 0;
      let skipped = 0;
      let failed = 0;

      for (const ph of firstVariant.placeholders) {
        if (!ph.width || !ph.height) {
          skipped++;
          continue;
        }

        const rawPosition = String(ph.position ?? "")
          .toLowerCase()
          .trim();

        if (!rawPosition) {
          skipped++;
          console.warn(
            `[variant-cache] Skipping print area with missing position for blueprint ${blueprintId}`,
          );
          continue;
        }

        const position = PRINTIFY_POSITION_TO_ENUM[rawPosition];

        if (!position) {
          skipped++;
          console.warn(
            `[variant-cache] Skipping unsupported print area position for blueprint ${blueprintId}: ${ph.position}`,
          );
          continue;
        }

        const widthMm = Math.round(ph.width * PX_TO_MM * 10) / 10;
        const heightMm = Math.round(ph.height * PX_TO_MM * 10) / 10;

        try {
          await prisma.blueprintPrintArea.upsert({
            where: {
              printifyBlueprintId_position: {
                printifyBlueprintId: blueprintId,
                position,
              },
            },
            create: {
              printifyBlueprintId: blueprintId,
              position,
              widthMm,
              heightMm,
            },
            update: {
              widthMm,
              heightMm,
              syncedAt: new Date(),
            },
          });
          synced++;
        } catch (e) {
          failed++;
          console.warn(
            `[variant-cache] Failed to sync print area for blueprint ${blueprintId} / ${ph.position}:`,
            e,
          );
        }
      }

      console.log(
        `[variant-cache] Synced print areas for blueprint ${blueprintId}: ${synced} synced, ${skipped} skipped, ${failed} failed`,
      );
    }
  }

  if (catalogVariants.length === 0) {
    throw new Error(`No variants found for blueprint ${blueprintId} / provider ${printProviderId}`);
  }

  // 3. Upload tiny dummy design image (1x1 transparent PNG)
  const dummyImageId = await uploadDummyDesignImage(client);

  // 4. Build dummy product payload — first 100 enabled, rest disabled
  //    Printify hard limit: max 100 variants with is_enabled: true
  if (catalogVariants.length > MAX_ENABLED_VARIANTS) {
    console.log(
      `[variant-cache] Blueprint ${blueprintId}: ${catalogVariants.length} variants, ` +
        `enabling first ${MAX_ENABLED_VARIANTS}, disabling ${catalogVariants.length - MAX_ENABLED_VARIANTS}`,
    );
  }

  const dummyPayload = {
    title: `${DUMMY_PRODUCT_TITLE_PREFIX} ${blueprintId}/${printProviderId} ${Date.now()}`,
    description: "Internal product to fetch variant costs. Auto-deleted.",
    blueprint_id: blueprintId,
    print_provider_id: printProviderId,
    variants: catalogVariants.map((v, idx) => ({
      id: v.id,
      price: 100, // $1.00 placeholder — Printify requires non-zero
      is_enabled: idx < MAX_ENABLED_VARIANTS,
    })),
    print_areas: buildDummyPrintAreas(catalogVariants, dummyImageId),
  };

  // 5. Create dummy product → response includes cost, sku, is_available per variant
  let dummyProduct: PrintifyProductResponse | null = null;
  try {
    dummyProduct = await client.createProduct(externalShopId, dummyPayload);
    dummyProductIds.push(dummyProduct.id);

    const shopVariants = dummyProduct.variants ?? [];

    // 5a. Collect cost data from response into a map
    const costMap = new Map<number, { cost: number; sku: string | null; isAvailable: boolean }>();
    for (const sv of shopVariants) {
      if (sv.cost !== undefined && sv.cost !== null) {
        costMap.set(sv.id, {
          cost: sv.cost,
          sku: sv.sku ?? null,
          isAvailable: sv.is_available ?? false,
        });
      }
    }

    // 5b. Check which variants are missing cost data (disabled variants may not return cost)
    const missingCostIds = catalogVariants.map((cv) => cv.id).filter((id) => !costMap.has(id));

    // 6. Batch fallback — create additional dummies for variants missing cost
    if (missingCostIds.length > 0) {
      console.warn(
        `[variant-cache] ${missingCostIds.length}/${catalogVariants.length} ` +
          `variants missing cost after dummy #1. Creating batch fallback.`,
      );

      for (let i = 0; i < missingCostIds.length; i += MAX_ENABLED_VARIANTS) {
        // Delay between batches to avoid overloading Printify product creation
        if (i > 0) {
          await new Promise((r) => setTimeout(r, BATCH_DELAY_MS));
        }

        const chunk = missingCostIds.slice(i, i + MAX_ENABLED_VARIANTS);
        const batchPayload = {
          title: `${DUMMY_PRODUCT_TITLE_PREFIX} batch ${blueprintId}/${printProviderId} ${Date.now()}`,
          description: "Batch cost lookup. Auto-deleted.",
          blueprint_id: blueprintId,
          print_provider_id: printProviderId,
          variants: chunk.map((id) => ({ id, price: 100, is_enabled: true })),
          print_areas: buildDummyPrintAreas(catalogVariants, dummyImageId, chunk),
        };

        try {
          const batchProduct = await client.createProduct(externalShopId, batchPayload);
          dummyProductIds.push(batchProduct.id);

          for (const sv of batchProduct.variants ?? []) {
            if (sv.cost != null && !costMap.has(sv.id)) {
              costMap.set(sv.id, {
                cost: sv.cost,
                sku: sv.sku ?? null,
                isAvailable: sv.is_available ?? false,
              });
            }
          }
        } catch (batchErr) {
          // Non-fatal: variants in this batch will use cost=0 fallback
          console.warn(
            `[variant-cache] Batch ${Math.floor(i / MAX_ENABLED_VARIANTS) + 1} failed:`,
            batchErr,
          );
        }
      }

      const stillMissing = catalogVariants.filter((cv) => !costMap.has(cv.id)).length;
      if (stillMissing > 0) {
        console.warn(
          `[variant-cache] ${stillMissing} variants still missing cost after batch fallback. Using cost=0.`,
        );
      }
    }

    // 7. Build option_id → value lookup from product.options[]
    //    (color hex + size names come from here, NOT from a separate endpoint)
    const optionLookup = buildOptionValueLookupFromProduct(dummyProduct.options ?? []);

    // 8. Persist only shop-derived commercial values. Catalog fields remain global.
    const colorHexByVariantId = new Map<number, string>();
    const commercialRows: VariantCatalogCommercialRow[] = catalogVariants.map((cv) => {
      const sv = shopVariants.find((s) => s.id === cv.id);
      const costData = costMap.get(cv.id);
      const optionIds = sv?.options ?? [];
      const colorOption = optionIds
        .map((id) => optionLookup.get(id))
        .find((o) => o?.type === "color");
      const colorHex = colorOption?.colors?.[0] ?? null;
      if (colorHex) colorHexByVariantId.set(cv.id, colorHex);

      return {
        printifyShopId,
        blueprintId,
        printProviderId,
        variantId: cv.id,
        sku: costData?.sku ?? sv?.sku ?? null,
        costCents: costData?.cost ?? sv?.cost ?? 0,
        isAvailable: costData?.isAvailable ?? sv?.is_available ?? false,
        fetchedAt: new Date(),
      };
    });

    // Sequential (not $transaction) to avoid P2028 timeout after the long
    // Printify API call. The scoped table is idempotent and shop-isolated.
    await dependencies.replaceCommercialRows({
      printifyShopId,
      blueprintId,
      printProviderId,
      rows: commercialRows,
    });
    recordCatalogEvent({
      type: "commercial.refresh",
      blueprintId,
      printProviderId,
      printifyShopId,
    });

    return mergeCatalogAndCommercialRows(catalogVariants, commercialRows, colorHexByVariantId);
  } finally {
    // 10. Cleanup — always delete ALL dummy products, even on error
    for (const productId of dummyProductIds) {
      try {
        await client.deleteProduct(externalShopId, productId);
      } catch (err) {
        // Non-fatal — orphan cleanup cron will retry
        console.warn(`[variant-cache] Failed to delete dummy product ${productId}:`, err);
      }
    }
  }
  } finally {
    await lease.release();
  }
}

function catalogInput(input: {
  tenantId: string;
  blueprintId: number;
  printProviderId: number;
  preferredAccountId: string | null;
}): CatalogLookupInput {
  return {
    tenantId: input.tenantId,
    blueprintId: input.blueprintId,
    printProviderId: input.printProviderId,
    preferredAccountId: input.preferredAccountId,
  };
}

function isWithinFreshWindow(rows: VariantCatalogCommercialRow[]): boolean {
  if (rows.length === 0) return false;
  const oldestFetchedAt = rows.reduce(
    (oldest, row) => (row.fetchedAt < oldest ? row.fetchedAt : oldest),
    new Date(),
  );
  return Date.now() - oldestFetchedAt.getTime() <= CACHE_TTL_MS;
}

function isWithinStaleWindow(rows: VariantCatalogCommercialRow[]): boolean {
  if (rows.length === 0) return false;
  const oldestFetchedAt = rows.reduce(
    (oldest, row) => (row.fetchedAt < oldest ? row.fetchedAt : oldest),
    new Date(),
  );
  return Date.now() - oldestFetchedAt.getTime() <= COMMERCIAL_STALE_TTL_MS;
}

function commercialRowsCoverCatalog(
  catalogVariants: CatalogReadResult["variants"],
  commercialRows: VariantCatalogCommercialRow[],
): boolean {
  const commercialIds = new Set(commercialRows.map((row) => row.variantId));
  return catalogVariants.every((variant) => commercialIds.has(variant.id));
}

function mergeCatalogAndCommercialRows(
  catalogVariants: CatalogReadResult["variants"],
  commercialRows: VariantCatalogCommercialRow[],
  colorHexByVariantId = new Map<number, string>(),
  assumeMissingAvailable = false,
): CachedVariant[] {
  const commercialByVariantId = new Map(commercialRows.map((row) => [row.variantId, row]));

  return catalogVariants.map((variant) => {
    const commercial = commercialByVariantId.get(variant.id);
    const colorName = variant.options.color ?? "Unknown";
    return {
      variantId: variant.id,
      colorName,
      colorHex: colorHexByVariantId.get(variant.id) ?? colorToHex(colorName),
      size: variant.options.size ?? "ONE_SIZE",
      sku: commercial?.sku ?? null,
      costCents: commercial?.costCents ?? 0,
      isAvailable: commercial?.isAvailable ?? assumeMissingAvailable,
    };
  });
}

// ─── Size grouping ─────────────────────────────────────────────────────────────

export const SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL", "6XL"];

export interface SizeGroup {
  size: string;
  availableColors: number;
  isAvailable: boolean;
  costCents: number;
  costDeltaCents: number; // delta vs smallest-size cost
}

/**
 * Group variants by unique sizes.
 * Computes cost delta relative to the smallest available size.
 */
export function groupSizes(variants: CachedVariant[]): SizeGroup[] {
  const sizeMap = new Map<string, CachedVariant[]>();
  for (const v of variants) {
    if (!sizeMap.has(v.size)) sizeMap.set(v.size, []);
    sizeMap.get(v.size)!.push(v);
  }

  const sortedSizes = Array.from(sizeMap.keys()).sort((a, b) => {
    const ia = SIZE_ORDER.indexOf(a);
    const ib = SIZE_ORDER.indexOf(b);
    // Unknown sizes fall to end, alphabetically
    if (ia === -1 && ib === -1) return a.localeCompare(b);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });

  const baseCostCents = sizeMap.get(sortedSizes[0])?.[0]?.costCents ?? 0;

  return sortedSizes.map((size) => {
    const sizeVariants = sizeMap.get(size)!;
    const availableColors = sizeVariants.filter((v) => v.isAvailable).length;
    const costCents = sizeVariants[0]?.costCents ?? 0;
    return {
      size,
      availableColors,
      isAvailable: availableColors > 0,
      costCents,
      costDeltaCents: costCents - baseCostCents,
    };
  });
}

// ─── Variant matrix computation ────────────────────────────────────────────────

export function computeVariantMatrix(
  variants: CachedVariant[],
  selectedColorNames: string[],
  selectedSizes: string[],
): number[] {
  const colorSet = new Set(selectedColorNames.map((c) => c.trim().toLowerCase()));
  const sizeSet = new Set(selectedSizes);

  return variants
    .filter(
      (v) => v.isAvailable && colorSet.has(v.colorName.trim().toLowerCase()) && sizeSet.has(v.size),
    )
    .map((v) => v.variantId);
}

/**
 * Per-color variant matrix computation.
 *
 * Each color has its own set of enabled sizes via `enabledSizesByColor`.
 * Falls back to `fallbackSizes` (global list) when a color has no entry in the map.
 *
 * Key matching is case-insensitive to handle minor casing differences between
 * store config and Printify catalog data.
 */
export function computeVariantMatrixPerColor(
  variants: CachedVariant[],
  selectedColorNames: string[],
  enabledSizesByColor: Record<string, string[]>,
  fallbackSizes: string[] = [],
): number[] {
  const colorSet = new Set(selectedColorNames.map((c) => c.trim().toLowerCase()));

  // Build a lowercase-keyed lookup for the size map
  const lowerSizesMap = new Map<string, Set<string>>();
  for (const [colorName, sizes] of Object.entries(enabledSizesByColor)) {
    lowerSizesMap.set(colorName.trim().toLowerCase(), new Set(sizes));
  }
  const fallbackSizeSet = new Set(fallbackSizes);

  return variants
    .filter((v) => {
      if (!v.isAvailable) return false;
      const lowerColor = v.colorName.trim().toLowerCase();
      if (!colorSet.has(lowerColor)) return false;

      // Per-color sizes, with fallback to global list
      const sizesForColor = lowerSizesMap.get(lowerColor) ?? fallbackSizeSet;
      return sizesForColor.has(v.size);
    })
    .map((v) => v.variantId);
}

/**
 * Build full variants array for Printify product payload (includes computed retail price, sku, status).
 * `baseRetailPriceUSD` is mapped to the lowest-cost available size.
 * `priceBySizeOverride` — optional map of { sizeName → priceUSD } to override auto-calculation.
 */
export function buildVariantPayload(
  variants: CachedVariant[],
  selectedColorNames: string[],
  selectedSizes: string[],
  baseRetailPriceUSD: number,
  priceBySizeOverride?: Record<string, number> | null,
): Array<{ id: number; price: number; is_enabled: boolean; sku?: string; is_default?: boolean }> {
  const colorSet = new Set(selectedColorNames.map((c) => c.trim().toLowerCase()));
  const sizeSet = new Set(selectedSizes);

  // Find minimum cost to calculate delta
  const minCostCents = variants.reduce(
    (min, v) => (v.isAvailable && v.costCents < min ? v.costCents : min),
    Infinity,
  );
  const validMinCost = minCostCents === Infinity ? 0 : minCostCents;

  let firstAvailable = true;

  return variants.map((v) => {
    const isSelected = colorSet.has(v.colorName.trim().toLowerCase()) && sizeSet.has(v.size);
    const isEnabled = isSelected && v.isAvailable;

    // Per-size override takes priority; otherwise auto-calculate: baseRetail + costDelta
    const overridePrice = priceBySizeOverride?.[v.size];
    const costDeltaCents = v.costCents - validMinCost;
    const retailPriceCents =
      overridePrice != null
        ? Math.round(overridePrice * 100)
        : Math.round(baseRetailPriceUSD * 100) + costDeltaCents;

    const payload: {
      id: number;
      price: number;
      is_enabled: boolean;
      sku?: string;
      is_default?: boolean;
    } = {
      id: v.variantId,
      price: Math.max(100, retailPriceCents), // Minimum $1.00 allowed by Printify
      is_enabled: isEnabled,
    };

    if (v.sku) {
      payload.sku = v.sku;
    }

    if (isEnabled && firstAvailable) {
      payload.is_default = true;
      firstAvailable = false;
    }

    return payload;
  });
}

/**
 * A single Shopify-bound variant derived from the Printify catalog:
 * Color + Size + unique SKU + retail price (USD).
 */
export interface ShopifyVariantPlanItem {
  printifyVariantId: number;
  colorName: string;
  colorHex: string | null;
  size: string | null;
  sku: string | null;
  priceUsd: number;
}

/**
 * Compute the enabled Printify variant IDs and the effective size list used for
 * the payload, supporting both per-color size maps and the legacy global list.
 * Shared by the Printify product payload and the Shopify variant plan so both
 * stages agree on which variants are enabled.
 */
export function computeEnabledVariantSelection(
  cachedVariants: CachedVariant[],
  selectedColorNames: string[],
  sizesByColor: Record<string, string[]> | null,
  enabledSizes: string[],
): { effectiveVariantIds: number[]; effectiveSizesForPayload: string[] } {
  const hasSizesByColor = sizesByColor != null && Object.keys(sizesByColor).length > 0;

  let effectiveVariantIds: number[];
  if (hasSizesByColor) {
    effectiveVariantIds = computeVariantMatrixPerColor(
      cachedVariants,
      selectedColorNames,
      sizesByColor,
      enabledSizes ?? [],
    );
  } else {
    const selectedSizes = enabledSizes ?? [];
    const effectiveSizes =
      selectedSizes.length > 0
        ? selectedSizes
        : [...new Set(cachedVariants.filter((v) => v.isAvailable).map((v) => v.size))];
    effectiveVariantIds = cachedVariants
      .filter((v) => {
        const lowerColor = v.colorName.trim().toLowerCase();
        const colorOk = selectedColorNames.some((c) => c.trim().toLowerCase() === lowerColor);
        return v.isAvailable && colorOk && effectiveSizes.includes(v.size);
      })
      .map((v) => v.variantId);
  }

  const effectiveSizesForPayload = hasSizesByColor
    ? [...new Set(Object.values(sizesByColor).flat())]
    : (enabledSizes?.length ?? 0) > 0
      ? enabledSizes
      : [...new Set(cachedVariants.filter((v) => v.isAvailable).map((v) => v.size))];

  return { effectiveVariantIds, effectiveSizesForPayload };
}

/**
 * Build the Shopify variant plan (Color + Size + SKU + price) for the enabled
 * variants, ordered by the given color order (storefront dropdown order) then
 * by catalog size order. Prices come from the Printify payload (cents → USD).
 */
export function buildShopifyVariantInputs(
  cachedVariants: CachedVariant[],
  variantPayload: Array<{ id: number; price: number; sku?: string }>,
  enabledVariantIds: number[],
  orderedColorNames: string[],
): ShopifyVariantPlanItem[] {
  const byId = new Map(cachedVariants.map((v) => [v.variantId, v]));
  const payloadById = new Map(variantPayload.map((p) => [p.id, p]));
  const colorRank = new Map(orderedColorNames.map((c, i) => [c.trim().toLowerCase(), i] as const));

  const items = enabledVariantIds
    .map((id): ShopifyVariantPlanItem | null => {
      const cv = byId.get(id);
      if (!cv) return null;
      const payload = payloadById.get(id);
      const priceCents = payload?.price ?? 0;
      return {
        printifyVariantId: cv.variantId,
        colorName: cv.colorName,
        colorHex: cv.colorHex,
        size: cv.size,
        sku: payload?.sku ?? cv.sku ?? null,
        priceUsd: Math.round(priceCents) / 100,
      };
    })
    .filter((v): v is ShopifyVariantPlanItem => v !== null);

  items.sort((a, b) => {
    const ra = colorRank.get(a.colorName.trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    const rb = colorRank.get(b.colorName.trim().toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });

  return items;
}

// ─── Internal helpers ──────────────────────────────────────────────────────────

/**
 * Build option value lookup from product.options[] response.
 * Maps option value ID → { type, title, colors? }.
 *
 * product.options example:
 *   [
 *     { name: "Colors", type: "color", values: [{ id: 831, title: "Heather Grey", colors: ["#a4a4a3"] }] },
 *     { name: "Sizes",  type: "size",  values: [{ id: 14, title: "S" }] }
 *   ]
 */
function buildOptionValueLookupFromProduct(
  options: PrintifyProductOption[],
): Map<number, { type: string; title: string; colors?: string[] }> {
  const lookup = new Map<number, { type: string; title: string; colors?: string[] }>();
  for (const opt of options) {
    for (const val of opt.values ?? []) {
      lookup.set(val.id, {
        type: opt.type,
        title: val.title,
        colors: val.colors,
      });
    }
  }
  return lookup;
}

/**
 * Upload a 1x1 transparent PNG to Printify as placeholder design.
 * Used for dummy products to fetch variant costs.
 */
async function uploadDummyDesignImage(client: PrintifyClient): Promise<string> {
  // Smallest valid PNG — 1x1 transparent pixel
  const TRANSPARENT_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkAAIAAAoAAv/lxKUAAAAASUVORK5CYII=";

  const result = await client.uploadImageBase64({
    fileName: "dummy_cost_lookup.png",
    contentsBase64: TRANSPARENT_PNG_BASE64,
  });
  return result.id;
}

function toCachedVariant(row: {
  variantId: number;
  colorName: string;
  colorHex: string | null;
  size: string;
  sku: string | null;
  costCents: number;
  isAvailable: boolean;
}): CachedVariant {
  return {
    variantId: row.variantId,
    colorName: row.colorName,
    colorHex: row.colorHex,
    size: row.size,
    sku: row.sku,
    costCents: row.costCents,
    isAvailable: row.isAvailable,
  };
}
