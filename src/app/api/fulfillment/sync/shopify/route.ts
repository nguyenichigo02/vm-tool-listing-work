import { NextResponse } from "next/server";
import { z } from "zod";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { FulfillmentLockError } from "@/lib/fulfillment/lock";
import {
  commitShopifyFfmSync,
  enrichExistingOrdersFromShopify,
  previewShopifyFfmSync,
} from "@/lib/fulfillment/shopify-sync";

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("preview"),
    storeCode: z.string().min(1),
    fallbackDays: z.number().int().min(1).max(30).optional(),
  }),
  z.object({
    action: z.literal("commit"),
    batchId: z.string().min(1),
  }),
  z.object({
    action: z.literal("enrich"),
    storeCode: z.string().min(1),
    daysBack: z.number().int().min(1).max(60).optional(),
  }),
]);

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Yêu cầu không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    if (parsed.data.action === "preview") {
      const result = await previewShopifyFfmSync({
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        storeCode: parsed.data.storeCode,
        fallbackDays: parsed.data.fallbackDays,
      });
      return NextResponse.json(result);
    }

    if (parsed.data.action === "enrich") {
      const result = await enrichExistingOrdersFromShopify({
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        storeCode: parsed.data.storeCode,
        daysBack: parsed.data.daysBack,
      });

      await recordFulfillmentAudit({
        tenantId: auth.session.tenantId,
        actorUserId: auth.session.userId,
        action: "ffm.shopify_sync.enriched",
        resourceType: "ffm_store_config",
        resourceId: result.storeCode,
        metadata: result,
        request,
      });

      return NextResponse.json(result);
    }

    const result = await commitShopifyFfmSync({
      tenantId: auth.session.tenantId,
      userId: auth.session.userId,
      batchId: parsed.data.batchId,
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.shopify_sync.committed",
      resourceType: "ffm_preview_batch",
      resourceId: parsed.data.batchId,
      metadata: result,
      request,
    });

    return NextResponse.json(result);
  } catch (err) {
    const status = err instanceof FulfillmentLockError ? 423 : 400;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Lỗi đồng bộ Shopify." },
      { status },
    );
  }
}
