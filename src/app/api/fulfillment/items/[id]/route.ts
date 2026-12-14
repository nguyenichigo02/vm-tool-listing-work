import { FfmIssueTag, FfmItemStatus } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";

const patchItemSchema = z.object({
  version: z.number().int().min(1),
  factoryCode: z.string().max(32).nullable().optional(),
  status: z.nativeEnum(FfmItemStatus).optional(),
  issueTag: z.nativeEnum(FfmIssueTag).nullable().optional(),
  factoryNote: z.string().max(500).nullable().optional(),
  csNote: z.string().max(500).nullable().optional(),
  trackingNumber: z.string().max(120).nullable().optional(),
  frontDesignUrl: z.string().max(500).nullable().optional(),
  mockupFrontUrl: z.string().max(500).nullable().optional(),
  productType: z.string().max(80).nullable().optional(),
  personalizeText: z.string().max(500).nullable().optional(),
  baseCost: z.number().min(0).max(99999).nullable().optional(),
  shippingCost: z.number().min(0).max(99999).nullable().optional(),
  totalCost: z.number().min(0).max(99999).nullable().optional(),
});

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  const body = await request.json().catch(() => null);
  const parsed = patchItemSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu cập nhật dòng không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const existing = await prisma.ffmOrderItem.findFirst({
    where: { id, tenantId: auth.session.tenantId },
    include: { order: true },
  });
  if (!existing) {
    return NextResponse.json({ error: "Không tìm thấy dòng đơn hàng." }, { status: 404 });
  }

  if (existing.version !== parsed.data.version) {
    return NextResponse.json(
      {
        error: "Dòng này vừa được nhân viên khác cập nhật. Vui lòng tải lại để tránh ghi đè.",
        conflict: true,
        latestItem: existing,
      },
      { status: 409 },
    );
  }

  let factoryId: string | null | undefined;
  let factoryCode: string | null | undefined;
  if (parsed.data.factoryCode !== undefined) {
    if (parsed.data.factoryCode === null || parsed.data.factoryCode.trim() === "") {
      factoryId = null;
      factoryCode = null;
    } else {
      const fac = await prisma.ffmFactory.findUnique({
        where: {
          tenantId_code: {
            tenantId: auth.session.tenantId,
            code: parsed.data.factoryCode.trim().toUpperCase(),
          },
        },
      });
      if (!fac) {
        return NextResponse.json(
          { error: `Mã xưởng "${parsed.data.factoryCode}" không tồn tại trong danh mục chuẩn.` },
          { status: 400 },
        );
      }
      factoryId = fac.id;
      factoryCode = fac.code;
    }
  }

  const isSwitchingFactory =
    factoryCode !== undefined &&
    existing.factoryCode !== null &&
    factoryCode !== existing.factoryCode;
  const shouldClearStaleFactoryCost =
    isSwitchingFactory &&
    !existing.trackingNumber &&
    existing.costSource !== "MANUAL" &&
    parsed.data.totalCost === undefined;
  const shouldRevertDoneOnSwitch =
    isSwitchingFactory &&
    !existing.trackingNumber &&
    parsed.data.status === undefined &&
    existing.status === FfmItemStatus.FF_DONE;

  // Optimistic lock update using updateMany with version check
  const nextStatus =
    parsed.data.status ??
    (shouldRevertDoneOnSwitch
      ? factoryCode
        ? FfmItemStatus.ROUTED
        : FfmItemStatus.NEW
      : factoryCode && existing.status === FfmItemStatus.NEW
        ? FfmItemStatus.ROUTED
        : existing.status);

  const res = await prisma.ffmOrderItem.updateMany({
    where: { id: existing.id, tenantId: auth.session.tenantId, version: parsed.data.version },
    data: {
      ...(factoryId !== undefined ? { factoryId, factoryCode } : {}),
      status: nextStatus,
      ...(parsed.data.issueTag !== undefined ? { issueTag: parsed.data.issueTag } : {}),
      ...(parsed.data.factoryNote !== undefined ? { factoryNote: parsed.data.factoryNote } : {}),
      ...(parsed.data.trackingNumber !== undefined
        ? { trackingNumber: parsed.data.trackingNumber }
        : {}),
      ...(parsed.data.frontDesignUrl !== undefined
        ? { frontDesignUrl: parsed.data.frontDesignUrl }
        : {}),
      ...(parsed.data.mockupFrontUrl !== undefined
        ? { mockupFrontUrl: parsed.data.mockupFrontUrl }
        : {}),
      ...(parsed.data.productType !== undefined ? { productType: parsed.data.productType } : {}),
      ...(parsed.data.personalizeText !== undefined
        ? { personalizeText: parsed.data.personalizeText }
        : {}),
      ...(shouldClearStaleFactoryCost
        ? {
            baseCost: null,
            shippingCost: null,
            totalCost: null,
            costSource: null,
            costUpdatedAt: null,
          }
        : {}),
      ...(parsed.data.baseCost !== undefined ? { baseCost: parsed.data.baseCost } : {}),
      ...(parsed.data.shippingCost !== undefined ? { shippingCost: parsed.data.shippingCost } : {}),
      ...(parsed.data.totalCost !== undefined
        ? {
            totalCost: parsed.data.totalCost,
            costSource: parsed.data.totalCost !== null ? "MANUAL" : null,
            costUpdatedAt: parsed.data.totalCost !== null ? new Date() : null,
          }
        : {}),
      updatedBy: auth.session.userId,
      version: { increment: 1 },
    },
  });

  if (res.count === 0) {
    return NextResponse.json(
      {
        error: "Dòng này vừa được nhân viên khác chỉnh sửa cùng lúc. Vui lòng thử lại.",
        conflict: true,
      },
      { status: 409 },
    );
  }

  if (parsed.data.csNote !== undefined) {
    await prisma.ffmOrder.update({
      where: { id: existing.orderId },
      data: { csNote: parsed.data.csNote },
    });
  }

  const updated = await prisma.ffmOrderItem.findUnique({
    where: { id: existing.id },
    include: {
      order: true,
      factory: { select: { id: true, code: true, label: true, colorHex: true } },
    },
  });

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.item.updated",
    resourceType: "ffm_order_item",
    resourceId: existing.id,
    metadata: {
      orderCode: existing.order.orderCode,
      factoryCode: updated?.factoryCode,
      status: updated?.status,
    },
    request,
  });

  return NextResponse.json({ item: updated });
}
