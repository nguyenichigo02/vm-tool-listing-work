import { FfmItemStatus } from "@prisma/client";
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
    select: { id: true, orderCode: true, orderCodeNorm: true },
  });

  if (!targetOrder) {
    return NextResponse.json(
      {
        error: `Không tìm thấy đơn đích #${parsed.data.targetOrderCode.replace(/^#/, "")} trong store ${sourceOrder.storeCode}.`,
      },
      { status: 404 },
    );
  }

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
