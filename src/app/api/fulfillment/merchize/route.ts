import { NextResponse } from "next/server";
import { z } from "zod";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { FulfillmentLockError } from "@/lib/fulfillment/lock";
import {
  commitCustomPush,
  commitMerchizePush,
  previewCustomPush,
  previewMerchizePush,
  syncMerchizeWholeOrder,
} from "@/lib/fulfillment/merchize-push";

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("custom_preview"),
    storeCode: z.string().min(1),
    scanDays: z.number().int().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("custom_commit"),
    batchId: z.string().min(1),
  }),
  z.object({
    action: z.literal("merchize_preview"),
    storeCode: z.string().min(1),
    scanDays: z.number().int().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("merchize_commit"),
    batchId: z.string().min(1),
  }),
  z.object({
    action: z.literal("sync_whole"),
    storeCode: z.string().min(1),
    scanDays: z.number().int().min(1).max(60).optional(),
  }),
]);

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Yêu cầu Merchize/Custom không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    switch (parsed.data.action) {
      case "custom_preview":
        return NextResponse.json(
          await previewCustomPush({
            tenantId: auth.session.tenantId,
            userId: auth.session.userId,
            storeCode: parsed.data.storeCode,
            scanDays: parsed.data.scanDays,
          }),
        );
      case "custom_commit": {
        const res = await commitCustomPush({
          tenantId: auth.session.tenantId,
          userId: auth.session.userId,
          batchId: parsed.data.batchId,
        });
        await recordFulfillmentAudit({
          tenantId: auth.session.tenantId,
          actorUserId: auth.session.userId,
          action: "ffm.custom.pushed",
          resourceType: "ffm_preview_batch",
          resourceId: parsed.data.batchId,
          metadata: res,
          request,
        });
        return NextResponse.json(res);
      }
      case "merchize_preview":
        return NextResponse.json(
          await previewMerchizePush({
            tenantId: auth.session.tenantId,
            userId: auth.session.userId,
            storeCode: parsed.data.storeCode,
            scanDays: parsed.data.scanDays,
          }),
        );
      case "merchize_commit": {
        const res = await commitMerchizePush({
          tenantId: auth.session.tenantId,
          userId: auth.session.userId,
          batchId: parsed.data.batchId,
        });
        await recordFulfillmentAudit({
          tenantId: auth.session.tenantId,
          actorUserId: auth.session.userId,
          action: "ffm.merchize.pushed",
          resourceType: "ffm_preview_batch",
          resourceId: parsed.data.batchId,
          metadata: res,
          request,
        });
        return NextResponse.json(res);
      }
      case "sync_whole": {
        const res = await syncMerchizeWholeOrder({
          tenantId: auth.session.tenantId,
          userId: auth.session.userId,
          storeCode: parsed.data.storeCode,
          scanDays: parsed.data.scanDays,
        });
        await recordFulfillmentAudit({
          tenantId: auth.session.tenantId,
          actorUserId: auth.session.userId,
          action: "ffm.merchize.synced_whole",
          resourceType: "ffm_store_config",
          metadata: { storeCode: parsed.data.storeCode, ...res },
          request,
        });
        return NextResponse.json(res);
      }
    }
  } catch (err) {
    const status = err instanceof FulfillmentLockError ? 423 : 400;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Lỗi Merchize/Custom." },
      { status },
    );
  }
}
