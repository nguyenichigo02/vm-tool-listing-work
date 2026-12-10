import { prisma } from "@/lib/db";
import { reconcileAllFulfillmentSources } from "./cost-sync";
import { toLosAngelesMonth } from "./normalize";
import { commitShopifyFfmSync, previewShopifyFfmSync } from "./shopify-sync";

export const FULFILLMENT_AUTO_SYNC_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const FULFILLMENT_AUTO_SYNC_JOB_ID = "fulfillment-auto-sync-30m";

export interface FulfillmentAutoSyncTenantResult {
  tenantId: string;
  storesPulled: number;
  ordersCreated: number;
  itemsCreated: number;
  reconciledItems: number;
  reconciledCosts: number;
  errors: string[];
}

/**
 * Periodically pulls new Shopify orders for every active configured FFM store
 * and reconciles fulfillment status/factory/tracking/cost across InkHub, CKF, and Merchize.
 */
export async function runFulfillmentAutoSyncForAllTenants(): Promise<{
  tenantsProcessed: number;
  totalOrdersCreated: number;
  totalItemsCreated: number;
  totalReconciledItems: number;
  results: FulfillmentAutoSyncTenantResult[];
}> {
  const activeStores = await prisma.ffmStoreConfig.findMany({
    where: {
      isActive: true,
      OR: [{ storeId: { not: null } }, { shopifyDomain: { not: null } }],
    },
    select: {
      tenantId: true,
      code: true,
      storeId: true,
      shopifyDomain: true,
      shopifyStaticTokenEnc: true,
      shopifyClientId: true,
      shopifyClientSecretEnc: true,
    },
    orderBy: [{ tenantId: "asc" }, { code: "asc" }],
  });

  const byTenant = new Map<string, typeof activeStores>();
  for (const st of activeStores) {
    // Only attempt Shopify pull when store has either a linked App Store or own Shopify credentials
    const hasShopifyCreds = Boolean(
      st.storeId ||
        (st.shopifyDomain &&
          (st.shopifyStaticTokenEnc || (st.shopifyClientId && st.shopifyClientSecretEnc))),
    );
    if (!hasShopifyCreds) continue;
    const list = byTenant.get(st.tenantId) ?? [];
    list.push(st);
    byTenant.set(st.tenantId, list);
  }

  const systemUserId = "system:ffm-auto-sync";
  const currentMonth = toLosAngelesMonth(new Date());
  const results: FulfillmentAutoSyncTenantResult[] = [];
  let totalOrdersCreated = 0;
  let totalItemsCreated = 0;
  let totalReconciledItems = 0;

  for (const [tenantId, stores] of byTenant.entries()) {
    let storesPulled = 0;
    let ordersCreated = 0;
    let itemsCreated = 0;
    const errors: string[] = [];

    for (const store of stores) {
      try {
        const preview = await previewShopifyFfmSync({
          tenantId,
          userId: systemUserId,
          storeCode: store.code,
          fallbackDays: 7,
        });
        storesPulled += 1;

        if (preview.orderCount > 0) {
          const committed = await commitShopifyFfmSync({
            tenantId,
            userId: systemUserId,
            batchId: preview.batchId,
          });
          ordersCreated += committed.ordersCreated;
          itemsCreated += committed.itemsCreated;
        }
      } catch (err) {
        errors.push(`${store.code}: ${err instanceof Error ? err.message : "Lỗi kéo Shopify"}`);
      }
    }

    let reconciledItems = 0;
    let reconciledCosts = 0;
    try {
      const rec = await reconcileAllFulfillmentSources({
        tenantId,
        userId: systemUserId,
        orderMonth: currentMonth,
        daysBack: 14,
      });
      reconciledItems = rec.totalItemsUpdated;
      reconciledCosts = rec.totalCostsUpdated;
      if (rec.inkhubError) errors.push(`InkHub: ${rec.inkhubError}`);
      if (rec.ckfError) errors.push(`CKF: ${rec.ckfError}`);
      if (rec.merchizeError) errors.push(`Merchize: ${rec.merchizeError}`);
    } catch (err) {
      errors.push(`Reconcile: ${err instanceof Error ? err.message : "Lỗi đối soát"}`);
    }

    await prisma.ffmSyncLog.create({
      data: {
        tenantId,
        userId: systemUserId,
        module: "AUTO_SYNC_30M",
        storeCode: "ALL",
        level: errors.length > 0 ? "WARN" : "INFO",
        resultCode: errors.length > 0 ? "PARTIAL" : "SUCCESS",
        message: `Auto-sync 30p (${storesPulled}/${stores.length} store): +${ordersCreated} đơn mới (${itemsCreated} dòng), đối soát ${reconciledItems} dòng (+${reconciledCosts} cost).`,
        metaJson: {
          storesPulled,
          totalStores: stores.length,
          ordersCreated,
          itemsCreated,
          reconciledItems,
          reconciledCosts,
          errors,
        },
      },
    });

    totalOrdersCreated += ordersCreated;
    totalItemsCreated += itemsCreated;
    totalReconciledItems += reconciledItems;
    results.push({
      tenantId,
      storesPulled,
      ordersCreated,
      itemsCreated,
      reconciledItems,
      reconciledCosts,
      errors,
    });
  }

  return {
    tenantsProcessed: results.length,
    totalOrdersCreated,
    totalItemsCreated,
    totalReconciledItems,
    results,
  };
}
