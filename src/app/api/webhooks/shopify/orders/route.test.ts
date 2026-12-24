import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyAndLogWebhook = vi.hoisted(() => vi.fn());
const orderFindUnique = vi.hoisted(() => vi.fn());
const orderCreate = vi.hoisted(() => vi.fn());
const orderUpdate = vi.hoisted(() => vi.fn());
const listingFindMany = vi.hoisted(() => vi.fn());

vi.mock("@/lib/webhooks/shopify", () => ({
  verifyAndLogWebhook,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    order: {
      findUnique: orderFindUnique,
      create: orderCreate,
      update: orderUpdate,
    },
    listing: {
      findMany: listingFindMany,
    },
  },
}));

import { POST } from "./route";

describe("POST /api/webhooks/shopify/orders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    verifyAndLogWebhook.mockResolvedValue({
      valid: true,
      storeId: "store-1",
      tenantId: "tenant-1",
      topic: "orders/create",
    });
    orderFindUnique.mockResolvedValue(null);
  });

  it("populates listingId on each matching OrderLineItem", async () => {
    listingFindMany.mockResolvedValue([
      { id: "listing-1", shopifyProductId: "gid://shopify/Product/111" },
      { id: "listing-2", shopifyProductId: "gid://shopify/Product/222" },
    ]);
    orderCreate.mockResolvedValue({ id: "order-1" });

    const req = new Request("http://localhost/api/webhooks/shopify/orders", {
      method: "POST",
      body: JSON.stringify({
        id: 999,
        order_number: 1001,
        total_price: "59.98",
        currency: "USD",
        fulfillment_status: null,
        line_items: [
          { product_id: 111, title: "Shirt A", quantity: 1, price: "29.99" },
          { product_id: 222, title: "Shirt B", quantity: 1, price: "29.99" },
        ],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, action: "created" });
    expect(orderCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          listingId: "listing-1",
          lineItems: {
            create: [
              expect.objectContaining({ title: "Shirt A", listingId: "listing-1" }),
              expect.objectContaining({ title: "Shirt B", listingId: "listing-2" }),
            ],
          },
        }),
      }),
    );
  });

  it("handles concurrent P2002 race on shopifyOrderId without returning 500", async () => {
    verifyAndLogWebhook.mockResolvedValue({
      valid: true,
      storeId: "store-1",
      tenantId: "tenant-1",
      topic: "orders/updated",
    });
    listingFindMany.mockResolvedValue([]);
    orderCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "7.7.0",
      }),
    );
    orderUpdate.mockResolvedValue({ id: "order-1" });

    const req = new Request("http://localhost/api/webhooks/shopify/orders", {
      method: "POST",
      body: JSON.stringify({
        id: 999,
        order_number: 1001,
        total_price: "29.99",
        currency: "USD",
        fulfillment_status: "fulfilled",
        line_items: [],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, action: "updated" });
    expect(orderUpdate).toHaveBeenCalledWith({
      where: { shopifyOrderId: "999" },
      data: { fulfillmentStatus: "FULFILLED" },
    });
  });
});
