/**
 * POST /api/webhooks/shopify/orders
 * Receives orders/create + orders/updated webhooks
 * Per-store HMAC verification → dedupe → insert Order + LineItems
 */

import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyAndLogWebhook } from "@/lib/webhooks/shopify";

export async function POST(request: Request) {
  // Must read raw body for HMAC verification
  const rawBody = Buffer.from(await request.arrayBuffer());
  const headers = request.headers;

  const result = await verifyAndLogWebhook(rawBody, headers);

  if (!result.valid) {
    return NextResponse.json({ error: "Invalid webhook" }, { status: 401 });
  }

  const { storeId, tenantId } = result;
  if (!storeId || !tenantId) {
    return NextResponse.json({ error: "Store context missing" }, { status: 400 });
  }

  try {
    const payload = JSON.parse(rawBody.toString("utf-8"));
    const shopifyOrderId = String(payload.id);

    // Dedupe — check unique constraint
    const existing = await prisma.order.findUnique({
      where: { shopifyOrderId },
    });

    if (existing) {
      // Update fulfillment status if orders/updated
      if (result.topic === "orders/updated") {
        const fulfillmentStatus = mapFulfillmentStatus(payload.fulfillment_status);
        await prisma.order.update({
          where: { shopifyOrderId },
          data: { fulfillmentStatus },
        });
      }
      return NextResponse.json({ ok: true, action: "updated" });
    }

    // Match all Shopify product IDs in this order to Listings in one query
    const rawLineItems: Array<Record<string, unknown>> = Array.isArray(payload.line_items)
      ? payload.line_items
      : [];
    const productGids = Array.from(
      new Set(
        rawLineItems
          .map((item) => (item.product_id != null ? `gid://shopify/Product/${String(item.product_id)}` : null))
          .filter((gid): gid is string => Boolean(gid)),
      ),
    );

    const listingByProductGid = new Map<string, string>();
    if (productGids.length > 0) {
      const matchedListings = await prisma.listing.findMany({
        where: {
          shopifyProductId: { in: productGids },
          tenantId,
        },
        select: { id: true, shopifyProductId: true },
      });
      for (const listing of matchedListings) {
        if (listing.shopifyProductId && !listingByProductGid.has(listing.shopifyProductId)) {
          listingByProductGid.set(listing.shopifyProductId, listing.id);
        }
      }
    }

    const lineItems = rawLineItems.map((item) => {
      const productGid =
        item.product_id != null ? `gid://shopify/Product/${String(item.product_id)}` : null;
      return {
        title: String(item.title || ""),
        quantity: Number(item.quantity || 1),
        priceUsd: parseFloat(String(item.price || "0")),
        listingId: productGid ? (listingByProductGid.get(productGid) ?? null) : null,
        listingVariantId: null as string | null,
      };
    });

    const listingId = lineItems.find((item) => item.listingId)?.listingId ?? null;
    const fulfillmentStatus = mapFulfillmentStatus(payload.fulfillment_status);

    // Insert order + line items (handle concurrent orders/create + orders/updated race)
    try {
      await prisma.order.create({
        data: {
          tenantId,
          storeId,
          listingId,
          shopifyOrderId,
          shopifyOrderNumber: String(payload.order_number || payload.name || ""),
          customerEmail: payload.email || null,
          totalUsd: parseFloat(String(payload.total_price || "0")),
          currency: String(payload.currency || "USD"),
          fulfillmentStatus,
          lineItems: {
            create: lineItems.map((item) => ({
              title: item.title,
              quantity: item.quantity,
              priceUsd: item.priceUsd,
              listingId: item.listingId,
              listingVariantId: item.listingVariantId,
            })),
          },
        },
      });

      return NextResponse.json({ ok: true, action: "created" });
    } catch (createError) {
      if (
        createError instanceof Prisma.PrismaClientKnownRequestError &&
        createError.code === "P2002"
      ) {
        if (result.topic === "orders/updated") {
          await prisma.order.update({
            where: { shopifyOrderId },
            data: { fulfillmentStatus },
          });
        }
        return NextResponse.json({ ok: true, action: "updated" });
      }
      throw createError;
    }
  } catch (error) {
    console.error("[Webhook Orders] Error:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Processing failed" },
      { status: 500 },
    );
  }
}

function mapFulfillmentStatus(status: string | null | undefined): "UNFULFILLED" | "FULFILLED" | "PARTIAL" {
  switch (status) {
    case "fulfilled":
      return "FULFILLED";
    case "partial":
      return "PARTIAL";
    default:
      return "UNFULFILLED";
  }
}
