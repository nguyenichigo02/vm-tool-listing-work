import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { ensureFulfillmentDefaults } from "@/lib/fulfillment/bootstrap";
import { normalizeSizeKey } from "@/lib/fulfillment/normalize";

const upsertSkuSchema = z.object({
  id: z.string().optional(),
  storeCode: z
    .string()
    .min(1)
    .max(20)
    .transform((v) => v.trim().toUpperCase()),
  productKind: z.enum(["Ornament", "Suncatcher"]),
  personalizedMode: z.enum(["YES", "NO", "BOTH"]),
  sizeKey: z
    .string()
    .min(1)
    .max(32)
    .transform((v) => normalizeSizeKey(v)),
  merchizeSku: z.string().min(1).max(64).trim(),
  merchizeType: z.string().min(1).max(120).trim(),
});

export async function GET(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  await ensureFulfillmentDefaults(auth.session.tenantId);

  const url = new URL(request.url);
  const storeCode = url.searchParams.get("storeCode")?.toUpperCase();

  const rules = await prisma.ffmMerchizeSkuRule.findMany({
    where: {
      tenantId: auth.session.tenantId,
      ...(storeCode ? { storeCode } : {}),
    },
    orderBy: [
      { storeCode: "asc" },
      { productKind: "asc" },
      { personalizedMode: "asc" },
      { sizeKey: "asc" },
    ],
  });

  return NextResponse.json({ rules });
}

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = upsertSkuSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu Merchize SKU không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const rule = parsed.data.id
    ? await prisma.ffmMerchizeSkuRule.update({
        where: { id: parsed.data.id },
        data: {
          storeCode: parsed.data.storeCode,
          productKind: parsed.data.productKind,
          personalizedMode: parsed.data.personalizedMode,
          sizeKey: parsed.data.sizeKey,
          merchizeSku: parsed.data.merchizeSku,
          merchizeType: parsed.data.merchizeType,
        },
      })
    : await prisma.ffmMerchizeSkuRule.upsert({
        where: {
          ffm_merchize_sku_unique_rule: {
            tenantId: auth.session.tenantId,
            storeCode: parsed.data.storeCode,
            productKind: parsed.data.productKind,
            personalizedMode: parsed.data.personalizedMode,
            sizeKey: parsed.data.sizeKey,
          },
        },
        update: {
          merchizeSku: parsed.data.merchizeSku,
          merchizeType: parsed.data.merchizeType,
        },
        create: {
          tenantId: auth.session.tenantId,
          storeCode: parsed.data.storeCode,
          productKind: parsed.data.productKind,
          personalizedMode: parsed.data.personalizedMode,
          sizeKey: parsed.data.sizeKey,
          merchizeSku: parsed.data.merchizeSku,
          merchizeType: parsed.data.merchizeType,
        },
      });

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.merchize_sku.upserted",
    resourceType: "ffm_merchize_sku",
    resourceId: rule.id,
    metadata: { storeCode: rule.storeCode, sizeKey: rule.sizeKey, merchizeSku: rule.merchizeSku },
    request,
  });

  return NextResponse.json({ rule });
}

export async function DELETE(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "Thiếu id rule." }, { status: 400 });
  }

  const existing = await prisma.ffmMerchizeSkuRule.findFirst({
    where: { id, tenantId: auth.session.tenantId },
  });
  if (!existing) {
    return NextResponse.json({ error: "Không tìm thấy rule." }, { status: 404 });
  }

  await prisma.ffmMerchizeSkuRule.delete({ where: { id: existing.id } });
  return NextResponse.json({ ok: true });
}
