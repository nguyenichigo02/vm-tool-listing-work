import { NextResponse } from "next/server";
import { z } from "zod";
import { encrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { ensureFulfillmentDefaults } from "@/lib/fulfillment/bootstrap";
import { getFfmShopifyClient } from "@/lib/fulfillment/shopify";

const patchStoreSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(80).optional(),
  storeId: z.string().nullable().optional(),
  shopifyDomain: z.string().max(120).nullable().optional(),
  shopifyClientId: z.string().max(120).nullable().optional(),
  shopifyClientSecret: z.string().max(256).optional(),
  shopifyStaticToken: z.string().max(256).optional(),
  ckfTabName: z.string().max(100).nullable().optional(),
  customTabName: z.string().max(100).nullable().optional(),
  merchizeBatchTab: z.string().max(100).nullable().optional(),
  merchizeWholeTab: z.string().max(100).nullable().optional(),
  orderHash: z.boolean().optional(),
  trackingStartDate: z.string().max(20).nullable().optional(),
  trackingStartAfterOrder: z.string().max(40).nullable().optional(),
  inkhubAliases: z.array(z.string().trim().min(1)).optional(),
  isActive: z.boolean().optional(),
});

const testStoreSchema = z.object({
  storeCode: z.string().min(1),
});

export async function GET() {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  await ensureFulfillmentDefaults(auth.session.tenantId);

  const [stores, appStores] = await Promise.all([
    prisma.ffmStoreConfig.findMany({
      where: { tenantId: auth.session.tenantId },
      orderBy: { code: "asc" },
    }),
    prisma.store.findMany({
      where: { tenantId: auth.session.tenantId, deletedAt: null },
      select: { id: true, name: true, shopifyDomain: true },
      orderBy: { name: "asc" },
    }),
  ]);

  return NextResponse.json({
    stores: stores.map((s) => ({
      id: s.id,
      code: s.code,
      label: s.label,
      storeId: s.storeId,
      shopifyDomain: s.shopifyDomain,
      shopifyClientId: s.shopifyClientId,
      hasClientSecret: Boolean(s.shopifyClientSecretEnc),
      hasStaticToken: Boolean(s.shopifyStaticTokenEnc),
      ffmTabPrefix: s.ffmTabPrefix,
      ckfTabName: s.ckfTabName,
      customTabName: s.customTabName,
      merchizeBatchTab: s.merchizeBatchTab,
      merchizeWholeTab: s.merchizeWholeTab,
      orderHash: s.orderHash,
      oneSizeConfigJson: s.oneSizeConfigJson,
      trackingStartDate: s.trackingStartDate,
      trackingStartAfterOrder: s.trackingStartAfterOrder,
      inkhubAliases: s.inkhubAliases,
      isActive: s.isActive,
    })),
    appStores,
  });
}

export async function PATCH(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = patchStoreSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu cấu hình store không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const existing = await prisma.ffmStoreConfig.findFirst({
    where: { id: parsed.data.id, tenantId: auth.session.tenantId },
  });
  if (!existing) {
    return NextResponse.json({ error: "Không tìm thấy store config." }, { status: 404 });
  }

  let secretEnc: Uint8Array<ArrayBuffer> | undefined;
  let tokenEnc: Uint8Array<ArrayBuffer> | undefined;
  let keyId: string | undefined;

  if (parsed.data.shopifyClientSecret && parsed.data.shopifyClientSecret.trim().length > 0) {
    const enc = encrypt(parsed.data.shopifyClientSecret.trim());
    secretEnc = enc.encrypted;
    keyId = enc.keyId;
  }
  if (parsed.data.shopifyStaticToken && parsed.data.shopifyStaticToken.trim().length > 0) {
    const enc = encrypt(parsed.data.shopifyStaticToken.trim());
    tokenEnc = enc.encrypted;
    keyId = enc.keyId;
  }

  const updated = await prisma.ffmStoreConfig.update({
    where: { id: existing.id },
    data: {
      ...(parsed.data.label !== undefined ? { label: parsed.data.label } : {}),
      ...(parsed.data.storeId !== undefined ? { storeId: parsed.data.storeId } : {}),
      ...(parsed.data.shopifyDomain !== undefined
        ? { shopifyDomain: parsed.data.shopifyDomain }
        : {}),
      ...(parsed.data.shopifyClientId !== undefined
        ? { shopifyClientId: parsed.data.shopifyClientId }
        : {}),
      ...(secretEnc ? { shopifyClientSecretEnc: secretEnc } : {}),
      ...(tokenEnc ? { shopifyStaticTokenEnc: tokenEnc } : {}),
      ...(keyId ? { encryptionKeyId: keyId } : {}),
      ...(parsed.data.ckfTabName !== undefined ? { ckfTabName: parsed.data.ckfTabName } : {}),
      ...(parsed.data.customTabName !== undefined
        ? { customTabName: parsed.data.customTabName }
        : {}),
      ...(parsed.data.merchizeBatchTab !== undefined
        ? { merchizeBatchTab: parsed.data.merchizeBatchTab }
        : {}),
      ...(parsed.data.merchizeWholeTab !== undefined
        ? { merchizeWholeTab: parsed.data.merchizeWholeTab }
        : {}),
      ...(parsed.data.orderHash !== undefined ? { orderHash: parsed.data.orderHash } : {}),
      ...(parsed.data.trackingStartDate !== undefined
        ? { trackingStartDate: parsed.data.trackingStartDate }
        : {}),
      ...(parsed.data.trackingStartAfterOrder !== undefined
        ? { trackingStartAfterOrder: parsed.data.trackingStartAfterOrder }
        : {}),
      ...(parsed.data.inkhubAliases !== undefined
        ? { inkhubAliases: parsed.data.inkhubAliases.map((a) => a.toLowerCase()) }
        : {}),
      ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
    },
  });

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.store_config.updated",
    resourceType: "ffm_store_config",
    resourceId: updated.id,
    metadata: { code: updated.code },
    request,
  });

  return NextResponse.json({ ok: true, id: updated.id, code: updated.code });
}

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = testStoreSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Thiếu storeCode." }, { status: 400 });
  }

  try {
    const { client, shopDomain } = await getFfmShopifyClient(
      auth.session.tenantId,
      parsed.data.storeCode,
    );
    const data = await client.graphql<{ shop: { name: string; myshopifyDomain: string } }>(
      `query { shop { name myshopifyDomain } }`,
    );
    return NextResponse.json({
      ok: true,
      shopName: data.shop.name,
      shopDomain: data.shop.myshopifyDomain || shopDomain,
    });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Kết nối Shopify thất bại." },
      { status: 400 },
    );
  }
}
