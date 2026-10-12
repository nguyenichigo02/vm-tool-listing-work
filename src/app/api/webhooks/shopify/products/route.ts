/**
 * POST /api/webhooks/shopify/products
 * Receives products/create and runs pending Shopify reconcile checks for that store now.
 */

import { NextResponse } from "next/server";
import { promoteWaitingExternalReconcileForStore } from "@/lib/publish/shopify-product-webhook";
import { verifyAndLogWebhook } from "@/lib/webhooks/shopify";

export async function POST(request: Request) {
  const rawBody = Buffer.from(await request.arrayBuffer());
  const result = await verifyAndLogWebhook(rawBody, request.headers);
  if (!result.valid) {
    return NextResponse.json({ error: "Invalid webhook" }, { status: 401 });
  }
  if (!result.storeId) {
    return NextResponse.json({ error: "Store context missing" }, { status: 400 });
  }

  if (result.topic === "products/create") {
    try {
      const promoted = await promoteWaitingExternalReconcileForStore(result.storeId);
      console.log("[Webhook/products] Verified Shopify product event", {
        storeId: result.storeId,
        shopDomain: result.shopDomain,
        topic: result.topic,
        webhookId: request.headers.get("x-shopify-webhook-id"),
        receivedAt: new Date().toISOString(),
        promotedReconcileJobs: promoted,
      });
    } catch (error) {
      console.error("[Webhook/products] Failed to promote reconcile jobs", {
        storeId: result.storeId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return NextResponse.json({ ok: true });
}
