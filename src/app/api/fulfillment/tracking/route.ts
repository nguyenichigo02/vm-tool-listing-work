import { FfmTrackingState } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { FulfillmentLockError } from "@/lib/fulfillment/lock";
import {
  applyYanwenPaste,
  getTrackingSummary,
  pushApprovedTrackingToShopify,
  reconcileTrackingWithShopify,
  syncTrackingFromSupplier,
} from "@/lib/fulfillment/tracking-sync";

const postSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("sync_supplier") }),
  z.object({
    action: z.literal("check_shopify"),
    storeCode: z.string().optional(),
  }),
  z.object({ action: z.literal("yanwen_paste"), rawText: z.string().min(1) }),
  z.object({
    action: z.literal("approve"),
    ids: z.array(z.string().min(1)).optional(),
    storeCode: z.string().optional(),
    approveAllReady: z.boolean().optional(),
    approved: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("set_state"),
    id: z.string().min(1),
    state: z.nativeEnum(FfmTrackingState),
    note: z.string().max(300).optional(),
  }),
  z.object({
    action: z.literal("push_shopify"),
    storeCode: z.string().optional(),
  }),
]);

export async function GET(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const storeCode = url.searchParams.get("storeCode")?.toUpperCase() || undefined;
  const stateParam = url.searchParams.get("state") as FfmTrackingState | null;
  const search = url.searchParams.get("search")?.trim() || undefined;

  const [summary, queue] = await Promise.all([
    getTrackingSummary(auth.session.tenantId),
    prisma.ffmTrackingQueue.findMany({
      where: {
        tenantId: auth.session.tenantId,
        ...(storeCode ? { storeCode } : {}),
        ...(stateParam && Object.values(FfmTrackingState).includes(stateParam)
          ? { state: stateParam }
          : {}),
        ...(search
          ? {
              OR: [
                { orderCode: { contains: search, mode: "insensitive" } },
                { yanwenNo: { contains: search, mode: "insensitive" } },
                { lastMileNo: { contains: search, mode: "insensitive" } },
                { itemsSummary: { contains: search, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      orderBy: [{ state: "asc" }, { orderNumberInt: "desc" }],
      take: 300,
    }),
  ]);

  return NextResponse.json({ summary, queue });
}

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Yêu cầu Tracking Sync không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    switch (parsed.data.action) {
      case "sync_supplier":
        return NextResponse.json(
          await syncTrackingFromSupplier({
            tenantId: auth.session.tenantId,
            userId: auth.session.userId,
          }),
        );
      case "check_shopify":
        return NextResponse.json(
          await reconcileTrackingWithShopify({
            tenantId: auth.session.tenantId,
            userId: auth.session.userId,
            storeCode: parsed.data.storeCode,
          }),
        );
      case "yanwen_paste":
        return NextResponse.json(
          await applyYanwenPaste({
            tenantId: auth.session.tenantId,
            userId: auth.session.userId,
            rawText: parsed.data.rawText,
          }),
        );
      case "approve": {
        const where = parsed.data.approveAllReady
          ? {
              tenantId: auth.session.tenantId,
              state: FfmTrackingState.READY,
              ...(parsed.data.storeCode ? { storeCode: parsed.data.storeCode.toUpperCase() } : {}),
            }
          : {
              tenantId: auth.session.tenantId,
              id: { in: parsed.data.ids ?? [] },
            };
        const res = await prisma.ffmTrackingQueue.updateMany({
          where,
          data: {
            approved: parsed.data.approved,
            approvedById: parsed.data.approved ? auth.session.userId : null,
            approvedAt: parsed.data.approved ? new Date() : null,
          },
        });
        return NextResponse.json({ ok: true, updatedCount: res.count });
      }
      case "set_state": {
        const row = await prisma.ffmTrackingQueue.findFirst({
          where: { id: parsed.data.id, tenantId: auth.session.tenantId },
        });
        if (!row)
          return NextResponse.json({ error: "Không tìm thấy dòng queue." }, { status: 404 });
        const updated = await prisma.ffmTrackingQueue.update({
          where: { id: row.id },
          data: {
            state: parsed.data.state,
            ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
            ...(parsed.data.state !== FfmTrackingState.READY ? { approved: false } : {}),
          },
        });
        return NextResponse.json({ row: updated });
      }
      case "push_shopify": {
        const res = await pushApprovedTrackingToShopify({
          tenantId: auth.session.tenantId,
          userId: auth.session.userId,
          storeCode: parsed.data.storeCode,
        });
        await recordFulfillmentAudit({
          tenantId: auth.session.tenantId,
          actorUserId: auth.session.userId,
          action: "ffm.tracking.pushed_shopify",
          resourceType: "ffm_tracking_queue",
          metadata: { storeCode: parsed.data.storeCode ?? "ALL", ...res },
          request,
        });
        return NextResponse.json(res);
      }
    }
  } catch (err) {
    const status = err instanceof FulfillmentLockError ? 423 : 400;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Lỗi Tracking Sync." },
      { status },
    );
  }
}
