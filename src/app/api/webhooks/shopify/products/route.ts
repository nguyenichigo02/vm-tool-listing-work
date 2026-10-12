/**
 * POST /api/webhooks/shopify/products
 * Receives products/create and runs pending Shopify reconcile checks for that store now.
 */

import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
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
    let correlatedListings: Array<Record<string, unknown>> = [];
    const externalId = result.externalId ?? "unknown";
    const variantSkus = result.variantSkus ?? [];
    const shopifyProductGid = externalId.startsWith("gid://")
      ? externalId
      : `gid://shopify/Product/${externalId}`;

    try {
      const conditions = [];
      if (externalId !== "unknown") {
        conditions.push({ shopifyProductId: externalId }, { shopifyProductId: shopifyProductGid });
      }
      if (variantSkus.length > 0) {
        conditions.push({ variants: { some: { sku: { in: variantSkus } } } });
      }

      if (conditions.length > 0) {
        const matches = await prisma.listing.findMany({
          where: { storeId: result.storeId, OR: conditions },
          take: 25,
          select: {
            id: true,
            wizardDraftId: true,
            printifyProductId: true,
            shopifyProductId: true,
            activePublishAttemptId: true,
            publishAttempts: {
              orderBy: { attemptNo: "desc" },
              take: 1,
              select: { id: true, attemptNo: true },
            },
            variants: {
              where: { sku: { in: variantSkus } },
              select: { sku: true },
            },
          },
        });
        correlatedListings = matches.map((listing) => ({
          draftId: listing.wizardDraftId,
          listingId: listing.id,
          publishAttemptId:
            listing.activePublishAttemptId ?? listing.publishAttempts[0]?.id ?? null,
          publishAttemptNo: listing.publishAttempts[0]?.attemptNo ?? null,
          printifyProductId: listing.printifyProductId,
          storedShopifyProductId: listing.shopifyProductId,
          matchingSkuCount: listing.variants.length,
          matchedByShopifyProductId:
            listing.shopifyProductId === externalId ||
            listing.shopifyProductId === shopifyProductGid,
        }));
      }
    } catch (error) {
      console.warn("[Webhook/products] Could not correlate Shopify product event", {
        storeId: result.storeId,
        shopifyProductId: externalId,
        variantSkuCount: variantSkus.length,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      const promoted = await promoteWaitingExternalReconcileForStore(result.storeId);
      console.log("[Webhook/products] Verified Shopify product event", {
        storeId: result.storeId,
        shopDomain: result.shopDomain,
        topic: result.topic,
        webhookId: request.headers.get("x-shopify-webhook-id"),
        shopifyProductId: externalId,
        variantSkuCount: variantSkus.length,
        correlatedListingCount: correlatedListings.length,
        correlatedListings,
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
