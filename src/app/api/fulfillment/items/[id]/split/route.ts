import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";

const splitSchema = z.object({
  splitQuantity: z.number().int().min(1),
  targetFactoryCode: z.string().max(32).optional(),
});

/**
 * POST /api/fulfillment/items/[id]/split
 * Splits an item with quantity >= 2 into two rows under the same parent FfmOrder
 * so staff can route each unit to the cheapest/best factory while preserving
 * exact total quantity reconciliation against Shopify.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const body = await request.json().catch(() => null);
  const parsed = splitSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Số lượng tách không hợp lệ.", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const existing = await prisma.ffmOrderItem.findFirst({
    where: { id, tenantId: auth.session.tenantId },
    include: { order: { include: { items: { select: { lineIndex: true } } } } },
  });
  if (!existing) {
    return NextResponse.json({ error: "Không tìm thấy dòng sản phẩm." }, { status: 404 });
  }
  if (existing.quantity < 2) {
    return NextResponse.json(
      { error: "Chỉ có thể tách dòng có số lượng từ 2 trở lên." },
      { status: 400 },
    );
  }
  if (parsed.data.splitQuantity >= existing.quantity) {
    return NextResponse.json(
      { error: `Số lượng tách phải nhỏ hơn tổng hiện tại (${existing.quantity}).` },
      { status: 400 },
    );
  }

  let targetFactoryId: string | null = null;
  let targetFactoryCode: string | null = null;
  if (parsed.data.targetFactoryCode?.trim()) {
    const fac = await prisma.ffmFactory.findUnique({
      where: {
        tenantId_code: {
          tenantId: auth.session.tenantId,
          code: parsed.data.targetFactoryCode.trim().toUpperCase(),
        },
      },
    });
    if (fac) {
      targetFactoryId = fac.id;
      targetFactoryCode = fac.code;
    }
  }

  const remainingQty = existing.quantity - parsed.data.splitQuantity;
  const maxLineIdx = existing.order.items.reduce((m, it) => Math.max(m, it.lineIndex), 0);

  const [updatedOriginal, createdSplit] = await prisma.$transaction([
    prisma.ffmOrderItem.update({
      where: { id: existing.id },
      data: {
        quantity: remainingQty,
        updatedBy: auth.session.userId,
        version: { increment: 1 },
      },
    }),
    prisma.ffmOrderItem.create({
      data: {
        tenantId: auth.session.tenantId,
        orderId: existing.orderId,
        lineIndex: maxLineIdx + 1,
        shopifyLineItemId: existing.shopifyLineItemId,
        factoryId: targetFactoryId,
        factoryCode: targetFactoryCode,
        status: targetFactoryCode ? "ROUTED" : "NEW",
        itemTitle: existing.itemTitle,
        parsedTitle: existing.parsedTitle,
        color: existing.color,
        size: existing.size,
        sku: existing.sku,
        quantity: parsed.data.splitQuantity,
        imageUrl: existing.imageUrl,
        personalizeText: existing.personalizeText,
        productType: existing.productType,
        frontDesignUrl: existing.frontDesignUrl,
        backDesignUrl: existing.backDesignUrl,
        mockupFrontUrl: existing.mockupFrontUrl,
        mockupBackUrl: existing.mockupBackUrl,
        splitFromItemId: existing.id,
        updatedBy: auth.session.userId,
      },
    }),
  ]);

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.item.split",
    resourceType: "ffm_order_item",
    resourceId: existing.id,
    metadata: {
      orderCode: existing.order.orderCode,
      originalQty: existing.quantity,
      remainingQty,
      splitQuantity: parsed.data.splitQuantity,
      newItemId: createdSplit.id,
    },
    request,
  });

  return NextResponse.json({
    ok: true,
    originalItemId: updatedOriginal.id,
    newItemId: createdSplit.id,
  });
}
