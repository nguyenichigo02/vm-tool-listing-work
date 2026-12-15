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
    const parentNormsToRestore = new Set<string>();
    for (const item of sourceOrder.items) {
      const pNorm = extractMergedIntoOrderNorm(item.factoryNote);
      if (pNorm) parentNormsToRestore.add(pNorm);
    }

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

      // Restore any MERGED_PLACEHOLDER items on the parent order (e.g. "Pay For Replacement Order" on #TM39370)
      if (parentNormsToRestore.size > 0) {
        await tx.ffmOrderItem.updateMany({
          where: {
            tenantId: auth.session.tenantId,
            costSource: "MERGED_PLACEHOLDER",
            order: {
              tenantId: auth.session.tenantId,
              storeCode: sourceOrder.storeCode,
              orderCodeNorm: { in: Array.from(parentNormsToRestore) },
            },
          },
          data: {
            factoryId: null,
            factoryCode: null,
            status: FfmItemStatus.NEW,
            trackingNumber: null,
            baseCost: null,
            shippingCost: null,
            totalCost: null,
            costSource: null,
            costUpdatedAt: null,
            factoryNote: null,
            updatedBy: auth.session.userId,
            version: { increment: 1 },
          },
        });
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

  // Case 1: One order is MANUAL (e.g. `19831287.39305`, 3 items = $43.37) and the other is NORMAL
  // (e.g. `#TM39370` "Pay For Replacement Order"): regardless of which card the user clicked
  // "Gộp đơn" on, ALWAYS keep the NORMAL Shopify order as parent:
  //   1. Backfill missing customer/address onto the NORMAL order.
  //   2. Tag all active MANUAL items with `Gộp vào: <normalOrder.orderCode>` so the standalone
  //      MANUAL card disappears and ALL of its real items render inside the NORMAL card with
  //      badge `Order ID: <manualCode>` (and full individual costs, zero double-counting).
  //   3. Resolve placeholder items on the NORMAL order (e.g. "Pay For Replacement Order") with
  //      `$0` (`costSource: "MERGED_PLACEHOLDER"`) so they are neither stuck in NEW nor flagged
  //      as Missing Cost, and total monthly cost equals the exact sum of the real MANUAL items.
  if (
    (sourceOrder.orderKind === FfmOrderKind.MANUAL &&
      targetOrder.orderKind === FfmOrderKind.NORMAL) ||
    (sourceOrder.orderKind === FfmOrderKind.NORMAL && targetOrder.orderKind === FfmOrderKind.MANUAL)
  ) {
    const manualOrder = sourceOrder.orderKind === FfmOrderKind.MANUAL ? sourceOrder : targetOrder;
    const normalOrder = sourceOrder.orderKind === FfmOrderKind.NORMAL ? sourceOrder : targetOrder;
    const activeManualItems = manualOrder.items.filter(
      (it) => it.status !== FfmItemStatus.CANCELLED,
    );
    const activeNormalItems = normalOrder.items.filter(
      (it) => it.status !== FfmItemStatus.CANCELLED,
    );
    if (activeManualItems.length === 0) {
      return NextResponse.json(
        { error: `Đơn manual ${manualOrder.orderCode} không có dòng sản phẩm nào đang hoạt động.` },
        { status: 400 },
      );
    }

    const mergedTag = buildMergedIntoTag(normalOrder.orderCode);
    const sourceFactory = activeManualItems.find((it) => it.factoryId && it.factoryCode);
    const sourceTracking =
      activeManualItems.find((it) => it.trackingNumber)?.trackingNumber ?? null;
    const sourceDone = activeManualItems.some(
      (it) => it.status === FfmItemStatus.FF_DONE || it.status === FfmItemStatus.TRACKING_UPDATED,
    );

    const placeholderNormalItems = activeNormalItems.filter((it) => {
      const hasNoCost = it.totalCost === null || Number(it.totalCost) <= 0;
      const isPlaceholderTitle = /pay for replacement|replacement order|invoice|custom order/i.test(
        it.parsedTitle,
      );
      const isBarePlaceholder = !it.color && !it.size && !it.sku;
      return hasNoCost && (isPlaceholderTitle || isBarePlaceholder);
    });

    await prisma.$transaction(async (tx) => {
      // 1. Backfill missing recipient/address on target NORMAL order (e.g. Pay For Replacement Order)
      const needsAddrBackfill =
        !normalOrder.customerName ||
        normalOrder.customerName === "Unknown" ||
        !normalOrder.zip ||
        normalOrder.zip === "—";
      if (needsAddrBackfill && manualOrder.customerName && manualOrder.customerName !== "Unknown") {
        await tx.ffmOrder.update({
          where: { id: normalOrder.id },
          data: {
            ...(!normalOrder.customerName || normalOrder.customerName === "Unknown"
              ? { customerName: manualOrder.customerName }
              : {}),
            ...(manualOrder.customerEmail && !normalOrder.customerEmail
              ? { customerEmail: manualOrder.customerEmail }
              : {}),
            ...(manualOrder.phone && !normalOrder.phone ? { phone: manualOrder.phone } : {}),
            ...(manualOrder.stateCode && !normalOrder.stateCode
              ? { stateCode: manualOrder.stateCode }
              : {}),
            ...(manualOrder.address1 && (!normalOrder.address1 || normalOrder.address1 === "—")
              ? { address1: manualOrder.address1 }
              : {}),
            ...(manualOrder.city && (!normalOrder.city || normalOrder.city === "—")
              ? { city: manualOrder.city }
              : {}),
            ...(manualOrder.zip && (!normalOrder.zip || normalOrder.zip === "—")
              ? { zip: manualOrder.zip }
              : {}),
          },
        });
      }

      // 2. Fold all active MANUAL items into the NORMAL parent card via `Gộp vào: <normalOrder>`
      for (const mItem of activeManualItems) {
        const stripped = stripMergedIntoTag(mItem.factoryNote);
        const nextNote = stripped ? `${mergedTag} | ${stripped}` : mergedTag;
        await tx.ffmOrderItem.update({
          where: { id: mItem.id },
          data: {
            factoryNote: nextNote,
            issueTag: null,
            updatedBy: auth.session.userId,
            version: { increment: 1 },
          },
        });
      }

      // 3. Mark placeholder NORMAL items (e.g. "Pay For Replacement Order") as resolved with $0
      const placeholderNote = `Đã gộp chi tiết từ ${manualOrder.orderCode}`;
      const placeholderStatus = sourceTracking
        ? FfmItemStatus.TRACKING_UPDATED
        : sourceDone
          ? FfmItemStatus.FF_DONE
          : FfmItemStatus.ROUTED;
      for (const pItem of placeholderNormalItems) {
        await tx.ffmOrderItem.update({
          where: { id: pItem.id },
          data: {
            ...(sourceFactory?.factoryId && sourceFactory.factoryCode
              ? { factoryId: sourceFactory.factoryId, factoryCode: sourceFactory.factoryCode }
              : {}),
            status: placeholderStatus,
            ...(sourceTracking && !pItem.trackingNumber ? { trackingNumber: sourceTracking } : {}),
            baseCost: 0,
            shippingCost: 0,
            totalCost: 0,
            costSource: "MERGED_PLACEHOLDER",
            costUpdatedAt: new Date(),
            factoryNote: placeholderNote,
            issueTag: null,
            updatedBy: auth.session.userId,
            version: { increment: 1 },
          },
        });
      }
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.order.manual_merged",
      resourceType: "ffm_order",
      resourceId: normalOrder.id,
      metadata: {
        sourceOrderCode: manualOrder.orderCode,
        targetOrderCode: normalOrder.orderCode,
        foldedManualItems: activeManualItems.length,
        resolvedPlaceholders: placeholderNormalItems.length,
      },
      request,
    });

    return NextResponse.json({
      ok: true,
      action: "merge",
      sourceOrderCode: manualOrder.orderCode,
      targetOrderCode: normalOrder.orderCode,
      updatedCount: activeManualItems.length,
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
