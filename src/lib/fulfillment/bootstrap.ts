import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { DEFAULT_FFM_FACTORIES, DEFAULT_FFM_STORES, DEFAULT_MERCHIZE_SKU_RULES } from "./constants";
import { GoogleSheetsClient, parseServiceAccountJson } from "./google-sheets";

/**
 * Idempotently ensure a tenant has the default standardized factories,
 * 7 store configs, and Merchize SKU rules seeded.
 */
export async function ensureFulfillmentDefaults(tenantId: string): Promise<void> {
  const [factoryCount, storeCount, skuCount] = await Promise.all([
    prisma.ffmFactory.count({ where: { tenantId } }),
    prisma.ffmStoreConfig.count({ where: { tenantId } }),
    prisma.ffmMerchizeSkuRule.count({ where: { tenantId } }),
  ]);

  if (factoryCount === 0) {
    await prisma.ffmFactory.createMany({
      data: DEFAULT_FFM_FACTORIES.map((f) => ({
        tenantId,
        code: f.code,
        label: f.label,
        sheetLabel: f.sheetLabel,
        aliases: f.aliases,
        colorHex: f.colorHex,
        sortOrder: f.sortOrder,
      })),
      skipDuplicates: true,
    });
  }

  if (storeCount === 0) {
    // Auto-link any existing Store rows by shopifyDomain
    const existingStores = await prisma.store.findMany({
      where: { tenantId, deletedAt: null },
      select: { id: true, shopifyDomain: true },
    });
    const byDomain = new Map(existingStores.map((s) => [s.shopifyDomain.toLowerCase(), s.id]));

    await prisma.ffmStoreConfig.createMany({
      data: DEFAULT_FFM_STORES.map((s) => ({
        tenantId,
        code: s.code,
        label: s.label,
        storeId: s.shopifyDomain ? (byDomain.get(s.shopifyDomain.toLowerCase()) ?? null) : null,
        shopifyDomain: s.shopifyDomain,
        ffmTabPrefix: s.ffmTabPrefix,
        ckfTabName: s.ckfTabName,
        customTabName: s.customTabName,
        merchizeBatchTab: s.merchizeBatchTab,
        merchizeWholeTab: s.merchizeWholeTab,
        orderHash: s.orderHash,
        oneSizeConfigJson: s.oneSizeConfigJson ?? undefined,
        trackingStartDate: s.trackingStartDate,
        trackingStartAfterOrder: s.trackingStartAfterOrder,
        inkhubAliases: s.inkhubAliases,
      })),
      skipDuplicates: true,
    });
  }

  if (skuCount === 0) {
    await prisma.ffmMerchizeSkuRule.createMany({
      data: DEFAULT_MERCHIZE_SKU_RULES.map((r) => ({
        tenantId,
        storeCode: r.storeCode,
        productKind: r.productKind,
        personalizedMode: r.personalizedMode,
        sizeKey: r.sizeKey,
        merchizeSku: r.merchizeSku,
        merchizeType: r.merchizeType,
      })),
      skipDuplicates: true,
    });
  }
}

export async function getTenantSheetsContext(tenantId: string): Promise<{
  client: GoogleSheetsClient;
  cred: {
    ckfSheetId: string;
    customSheetId: string;
    merchizeSheetId: string;
    legacyFfmSheetId: string;
    lookupMode: string;
    notifyCustomer: boolean;
    notifyIfDelivered: boolean;
    stuckDays: number;
    t17ApiKey: string | null;
  };
}> {
  const row = await prisma.ffmGoogleCredential.findUnique({ where: { tenantId } });
  if (!row?.serviceAccountJsonEnc) {
    throw new Error(
      "Chưa cấu hình Google Service Account JSON. Vui lòng vào tab Cấu hình để nhập.",
    );
  }
  const saJson = decrypt(row.serviceAccountJsonEnc);
  const sa = parseServiceAccountJson(saJson);
  const t17ApiKey = row.t17ApiKeyEnc ? decrypt(row.t17ApiKeyEnc) : null;

  return {
    client: new GoogleSheetsClient(sa),
    cred: {
      ckfSheetId: row.ckfSheetId,
      customSheetId: row.customSheetId,
      merchizeSheetId: row.merchizeSheetId,
      legacyFfmSheetId: row.legacyFfmSheetId,
      lookupMode: row.lookupMode,
      notifyCustomer: row.notifyCustomer,
      notifyIfDelivered: row.notifyIfDelivered,
      stuckDays: row.stuckDays,
      t17ApiKey,
    },
  };
}
