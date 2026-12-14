import { FfmItemStatus, FfmOrderKind } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import {
  buildMergedIntoTag,
  extractMergedIntoOrderNorm,
  stripMergedIntoTag,
} from "@/lib/fulfillment/cost-sync";
import { normalizeOrderCode } from "@/lib/fulfillment/normalize";

const mergeSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("merge"),
    sourceOrderId: z.string().min(1),
    targetOrderCode: z.string().min(1).max(60).trim(),
  }),
  z.object({
    action: z.literal("unmerge"),
    sourceOrderId: z.string().min(1),
  }),
]);

/**
 * POST /api/fulfillment/orders/merge
 * Links or unlinks a sibling Shopify order (e.g. #TM39575) into a target Shopify order
 * (e.g. #TM39572) when staff cancel #TM39575 on Printify and add its item(s) into #TM39572.
 * Keeps both orders in FFM Master so tracking syncs to both Shopify orders while InkHub
 * allocates combined cost across all items without double-counting.
 */
export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = mergeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu gộp đơn không hợp lệ.", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const sourceOrder = await prisma.ffmOrder.findFirst({
    where: {
      id: parsed.data.sourceOrderId,
      tenantId: auth.session.tenantId,
    },
    include: { items: { orderBy: { lineIndex: "asc" } } },
  });

  if (!sourceOrder) {
    return NextResponse.json({ error: "Không tìm thấy đơn nguồn." }, { status: 404 });
  }

  if (parsed.data.action === "unmerge") {
    let updatedCount = 0;
    await prisma.$transaction(async (tx) => {
      for (const item of sourceOrder.items) {
        if (!extractMergedIntoOrderNorm(item.factoryNote)) continue;
        const cleanedNote = stripMergedIntoTag(item.factoryNote);
        const hasCost = item.totalCost !== null && Number(item.totalCost) > 0;
        const shouldRevertToNew =
          item.status === FfmItemStatus.ROUTED && !item.factoryCode && !hasCost;
        await tx.ffmOrderItem.update({
          where: { id: item.id },
          data: {
            factoryNote: cleanedNote,
            ...(shouldRevertToNew ? { status: FfmItemStatus.NEW } : {}),
            updatedBy: auth.session.userId,
            version: { increment: 1 },
          },
        });
        updatedCount += 1;
      }
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.order.unmerged",
      resourceType: "ffm_order",
      resourceId: sourceOrder.id,
      metadata: {
        sourceOrderCode: sourceOrder.orderCode,
        updatedCount,
      },
      request,
    });

    return NextResponse.json({
      ok: true,
      action: "unmerge",
      sourceOrderCode: sourceOrder.orderCode,
      updatedCount,
    });
  }

  const targetNorm = normalizeOrderCode(parsed.data.targetOrderCode);
  if (!targetNorm) {
    return NextResponse.json({ error: "Mã đơn đích không hợp lệ." }, { status: 400 });
  }
  if (targetNorm === sourceOrder.orderCodeNorm) {
    return NextResponse.json({ error: "Không thể gộp đơn vào chính nó." }, { status: 400 });
  }

  const targetOrder = await prisma.ffmOrder.findFirst({
    where: {
      tenantId: auth.session.tenantId,
      storeCode: sourceOrder.storeCode,
      orderCodeNorm: targetNorm,
    },
    include: { items: { orderBy: { lineIndex: "asc" } } },
  });

  if (!targetOrder) {
    return NextResponse.json(
      {
        error: `Không tìm thấy đơn đích #${parsed.data.targetOrderCode.replace(/^#/, "")} trong store ${sourceOrder.storeCode}.`,
      },
      { status: 404 },
    );
  }

  // Case 1: Merging a standalone MANUAL order (e.g. `19831287.39305`, 3 items = $28.92)
  // directly into a NORMAL Shopify order (e.g. `#TM39370` "Pay For Replacement Order"):
  // copy factory/status/tracking/total cost + recipient info onto target order, tag `Order ID: ...`,
  // and delete the redundant standalone MANUAL order to prevent double-costing.
  if (sourceOrder.orderKind === FfmOrderKind.MANUAL) {
    const activeSourceItems = sourceOrder.items.filter(
      (it) => it.status !== FfmItemStatus.CANCELLED,
    );
    const activeTargetItems = targetOrder.items.filter(
      (it) => it.status !== FfmItemStatus.CANCELLED,
    );
    if (activeTargetItems.length === 0) {
      return NextResponse.json(
        { error: `Đơn đích ${targetOrder.orderCode} không có dòng sản phẩm nào đang hoạt động.` },
        { status: 400 },
      );
    }

    const orderIdTag = `Order ID: ${sourceOrder.orderCode}`;
    const totalBase = activeSourceItems.reduce((s, it) => s + Number(it.baseCost ?? 0), 0);
    const totalShip = activeSourceItems.reduce((s, it) => s + Number(it.shippingCost ?? 0), 0);
    const totalCostSum = activeSourceItems.reduce((s, it) => s + Number(it.totalCost ?? 0), 0);
    const sourceFactory = activeSourceItems.find((it) => it.factoryId && it.factoryCode);
    const sourceTracking =
      activeSourceItems.find((it) => it.trackingNumber)?.trackingNumber ?? null;
    const sourceImage = activeSourceItems.find((it) => it.imageUrl)?.imageUrl ?? null;
    const sourceDone = activeSourceItems.some(
      (it) => it.status === FfmItemStatus.FF_DONE || it.status === FfmItemStatus.TRACKING_UPDATED,
    );

    const openTargets = activeTargetItems.filter(
      (it) =>
        it.status === FfmItemStatus.NEW ||
        it.status === FfmItemStatus.ROUTED ||
        it.status === FfmItemStatus.PENDING ||
        it.status === FfmItemStatus.HAS_ISSUE ||
        it.totalCost === null ||
        Number(it.totalCost) <= 0,
    );
    const recipientsToUpdate = openTargets.length > 0 ? openTargets : activeTargetItems;
    const count = recipientsToUpdate.length;
    const splitEven = (val: number) => {
      const cents = Math.round(val * 100);
      const base = Math.floor(cents / count);
      const rem = cents - base * count;
      return Array.from({ length: count }, (_, idx) => (base + (idx < rem ? 1 : 0)) / 100);
    };
    const perTotals = totalCostSum > 0 ? splitEven(totalCostSum) : [];
    const perBases = totalBase > 0 ? splitEven(totalBase) : [];
    const perShips = totalShip > 0 ? splitEven(totalShip) : [];

    await prisma.$transaction(async (tx) => {
      // Backfill missing recipient/address on target order (e.g. Pay For Replacement Order)
      const needsAddrBackfill =
        !targetOrder.customerName ||
        targetOrder.customerName === "Unknown" ||
        !targetOrder.zip ||
        targetOrder.zip === "—";
      if (needsAddrBackfill && sourceOrder.customerName && sourceOrder.customerName !== "Unknown") {
        await tx.ffmOrder.update({
          where: { id: targetOrder.id },
          data: {
            ...(!targetOrder.customerName || targetOrder.customerName === "Unknown"
              ? { customerName: sourceOrder.customerName }
              : {}),
            ...(sourceOrder.customerEmail && !targetOrder.customerEmail
              ? { customerEmail: sourceOrder.customerEmail }
              : {}),
            ...(sourceOrder.phone && !targetOrder.phone ? { phone: sourceOrder.phone } : {}),
            ...(sourceOrder.stateCode && !targetOrder.stateCode
              ? { stateCode: sourceOrder.stateCode }
              : {}),
            ...(sourceOrder.address1 && (!targetOrder.address1 || targetOrder.address1 === "—")
              ? { address1: sourceOrder.address1 }
              : {}),
            ...(sourceOrder.city && (!targetOrder.city || targetOrder.city === "—")
              ? { city: sourceOrder.city }
              : {}),
            ...(sourceOrder.zip && (!targetOrder.zip || targetOrder.zip === "—")
              ? { zip: sourceOrder.zip }
              : {}),
          },
        });
      }

      for (let idx = 0; idx < recipientsToUpdate.length; idx++) {
        const tItem = recipientsToUpdate[idx];
        const existingNote = (tItem.factoryNote ?? "").trim();
        const nextNote = existingNote.includes(orderIdTag)
          ? existingNote
          : existingNote
            ? `${orderIdTag} | ${existingNote}`
            : orderIdTag;
        const nextStatus = sourceTracking
          ? FfmItemStatus.TRACKING_UPDATED
          : sourceDone
            ? FfmItemStatus.FF_DONE
            : sourceFactory && tItem.status === FfmItemStatus.NEW
              ? FfmItemStatus.ROUTED
              : tItem.status;

        await tx.ffmOrderItem.update({
          where: { id: tItem.id },
          data: {
            ...(sourceFactory?.factoryId && sourceFactory.factoryCode
              ? { factoryId: sourceFactory.factoryId, factoryCode: sourceFactory.factoryCode }
              : {}),
            status: nextStatus,
            ...(sourceTracking && !tItem.trackingNumber ? { trackingNumber: sourceTracking } : {}),
            ...(sourceImage && !tItem.imageUrl ? { imageUrl: sourceImage } : {}),
            ...(totalCostSum > 0 && tItem.costSource !== "MANUAL"
              ? {
                  baseCost: perBases[idx] ?? null,
                  shippingCost: perShips[idx] ?? null,
                  totalCost: perTotals[idx] ?? null,
                  costSource: "INKHUB",
                  costUpdatedAt: new Date(),
                }
              : {}),
            factoryNote: nextNote,
            issueTag: null,
            updatedBy: auth.session.userId,
            version: { increment: 1 },
          },
        });
      }

      await tx.ffmOrder.delete({ where: { id: sourceOrder.id } });
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.order.manual_merged",
      resourceType: "ffm_order",
      resourceId: targetOrder.id,
      metadata: {
        sourceOrderCode: sourceOrder.orderCode,
        targetOrderCode: targetOrder.orderCode,
        updatedCount: recipientsToUpdate.length,
        totalCostMerged: Math.round(totalCostSum * 100) / 100,
      },
      request,
    });

    return NextResponse.json({
      ok: true,
      action: "merge",
      sourceOrderCode: sourceOrder.orderCode,
      targetOrderCode: targetOrder.orderCode,
      updatedCount: recipientsToUpdate.length,
      deletedManualSource: true,
    });
  }

  // Case 2: Merging a NORMAL Shopify order (e.g. #TM39575) into another NORMAL Shopify order (#TM39572)

  const mergedTag = buildMergedIntoTag(targetOrder.orderCode);
  let updatedCount = 0;

  await prisma.$transaction(async (tx) => {
    for (const item of sourceOrder.items) {
      if (item.status === FfmItemStatus.CANCELLED) continue;
      const stripped = stripMergedIntoTag(item.factoryNote);
      const nextNote = stripped ? `${mergedTag} | ${stripped}` : mergedTag;
      const nextStatus = item.status === FfmItemStatus.NEW ? FfmItemStatus.ROUTED : item.status;

      await tx.ffmOrderItem.update({
        where: { id: item.id },
        data: {
          factoryNote: nextNote,
          status: nextStatus,
          issueTag: null,
          updatedBy: auth.session.userId,
          version: { increment: 1 },
        },
      });
      updatedCount += 1;
    }
  });

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.order.merged",
    resourceType: "ffm_order",
    resourceId: sourceOrder.id,
    metadata: {
      sourceOrderCode: sourceOrder.orderCode,
      targetOrderCode: targetOrder.orderCode,
      updatedCount,
    },
    request,
  });

  return NextResponse.json({
    ok: true,
    action: "merge",
    sourceOrderCode: sourceOrder.orderCode,
    targetOrderCode: targetOrder.orderCode,
    updatedCount,
  });
}
