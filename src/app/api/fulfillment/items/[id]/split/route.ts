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

  const txResult = await prisma.$transaction(async (tx) => {
    const existing = await tx.ffmOrderItem.findFirst({
      where: { id, tenantId: auth.session.tenantId },
      include: { order: { include: { items: { select: { lineIndex: true } } } } },
    });
    if (!existing) {
      return { status: 404 as const, error: "Không tìm thấy dòng sản phẩm." };
    }
    if (existing.quantity < 2) {
      return { status: 400 as const, error: "Chỉ có thể tách dòng có số lượng từ 2 trở lên." };
    }
    if (parsed.data.splitQuantity >= existing.quantity) {
      return {
        status: 400 as const,
        error: `Số lượng tách phải nhỏ hơn tổng hiện tại (${existing.quantity}).`,
      };
    }

    const remainingQty = existing.quantity - parsed.data.splitQuantity;
    const maxLineIdx = existing.order.items.reduce((m, it) => Math.max(m, it.lineIndex), 0);

    const updated = await tx.ffmOrderItem.updateMany({
      where: {
        id: existing.id,
        tenantId: auth.session.tenantId,
        version: existing.version,
      },
      data: {
        quantity: remainingQty,
        updatedBy: auth.session.userId,
        version: { increment: 1 },
      },
    });

    if (updated.count === 0) {
      return {
        status: 409 as const,
        error: "Dòng sản phẩm vừa được cập nhật bởi thao tác khác. Vui lòng tải lại.",
      };
    }

    const createdSplit = await tx.ffmOrderItem.create({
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
    });

    return {
      status: 200 as const,
      existingId: existing.id,
      orderCode: existing.order.orderCode,
      originalQty: existing.quantity,
      remainingQty,
      newItemId: createdSplit.id,
    };
  });

  if (txResult.status !== 200) {
    return NextResponse.json({ error: txResult.error }, { status: txResult.status });
  }

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.item.split",
    resourceType: "ffm_order_item",
    resourceId: txResult.existingId,
    metadata: {
      orderCode: txResult.orderCode,
      originalQty: txResult.originalQty,
      remainingQty: txResult.remainingQty,
      splitQuantity: parsed.data.splitQuantity,
      newItemId: txResult.newItemId,
    },
    request,
  });

  return NextResponse.json({
    ok: true,
    originalItemId: txResult.existingId,
    newItemId: txResult.newItemId,
  });
}
