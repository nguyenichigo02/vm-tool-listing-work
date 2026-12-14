import { FfmIssueTag, FfmItemStatus } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";

const bulkUpdateSchema = z.object({
  itemIds: z.array(z.string().min(1)).min(1).max(200),
  factoryCode: z.string().max(32).nullable().optional(),
  status: z.nativeEnum(FfmItemStatus).optional(),
  issueTag: z.nativeEnum(FfmIssueTag).nullable().optional(),
  factoryNote: z.string().max(500).nullable().optional(),
});

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = bulkUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu cập nhật hàng loạt không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  let factoryId: string | null | undefined;
  let factoryCode: string | null | undefined;
  if (parsed.data.factoryCode !== undefined) {
    if (!parsed.data.factoryCode) {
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
          { error: `Mã xưởng "${parsed.data.factoryCode}" không tồn tại.` },
          { status: 400 },
        );
      }
      factoryId = fac.id;
      factoryCode = fac.code;
    }
  }

  let updatedCount = 0;

  if (factoryId !== undefined) {
    // When bulk-switching factories, clear stale auto-synced cost and revert untracked FF_DONE
    // items back to ROUTED/NEW so old-factory cost (e.g. Beeful) never carries over to the new factory.
    const existingItems = await prisma.ffmOrderItem.findMany({
      where: {
        tenantId: auth.session.tenantId,
        id: { in: parsed.data.itemIds },
      },
      select: {
        id: true,
        factoryCode: true,
        status: true,
        trackingNumber: true,
        costSource: true,
      },
    });

    await prisma.$transaction(async (tx) => {
      for (const ex of existingItems) {
        const isSwitching = ex.factoryCode !== null && factoryCode !== ex.factoryCode;
        const shouldClearCost = isSwitching && !ex.trackingNumber && ex.costSource !== "MANUAL";
        const nextStatus =
          parsed.data.status ??
          (isSwitching && !ex.trackingNumber && ex.status === FfmItemStatus.FF_DONE
            ? factoryCode
              ? FfmItemStatus.ROUTED
              : FfmItemStatus.NEW
            : factoryCode && ex.status === FfmItemStatus.NEW
              ? FfmItemStatus.ROUTED
              : ex.status);

        await tx.ffmOrderItem.update({
          where: { id: ex.id },
          data: {
            factoryId,
            factoryCode,
            status: nextStatus,
            ...(shouldClearCost
              ? {
                  baseCost: null,
                  shippingCost: null,
                  totalCost: null,
                  costSource: null,
                  costUpdatedAt: null,
                }
              : {}),
            ...(parsed.data.issueTag !== undefined ? { issueTag: parsed.data.issueTag } : {}),
            ...(parsed.data.factoryNote !== undefined
              ? { factoryNote: parsed.data.factoryNote }
              : {}),
            updatedBy: auth.session.userId,
            version: { increment: 1 },
          },
        });
        updatedCount += 1;
      }
    });
  } else {
    const res = await prisma.ffmOrderItem.updateMany({
      where: {
        tenantId: auth.session.tenantId,
        id: { in: parsed.data.itemIds },
      },
      data: {
        ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
        ...(parsed.data.issueTag !== undefined ? { issueTag: parsed.data.issueTag } : {}),
        ...(parsed.data.factoryNote !== undefined ? { factoryNote: parsed.data.factoryNote } : {}),
        updatedBy: auth.session.userId,
        version: { increment: 1 },
      },
    });
    updatedCount = res.count;
  }

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.items.bulk_updated",
    resourceType: "ffm_order_item",
    metadata: {
      count: updatedCount,
      factoryCode: factoryCode ?? undefined,
      status: parsed.data.status,
    },
    request,
  });

  return NextResponse.json({ ok: true, updatedCount });
}
