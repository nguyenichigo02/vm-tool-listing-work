import { beforeEach, describe, expect, it, vi } from "vitest";

const requireFulfillmentAccess = vi.hoisted(() => vi.fn());
const recordFulfillmentAudit = vi.hoisted(() => vi.fn());
const ffmFactoryFindUnique = vi.hoisted(() => vi.fn());
const ffmOrderItemFindFirst = vi.hoisted(() => vi.fn());
const ffmOrderItemUpdateMany = vi.hoisted(() => vi.fn());
const ffmOrderItemCreate = vi.hoisted(() => vi.fn());
const transaction = vi.hoisted(() => vi.fn());

vi.mock("@/lib/fulfillment/auth", () => ({
  requireFulfillmentAccess,
  recordFulfillmentAudit,
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    ffmFactory: { findUnique: ffmFactoryFindUnique },
    $transaction: transaction,
  },
}));

import { POST } from "./route";

describe("POST /api/fulfillment/items/[id]/split", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireFulfillmentAccess.mockResolvedValue({
      ok: true,
      session: { tenantId: "tenant-1", userId: "user-1", role: "ADMIN" },
    });
    transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        ffmOrderItem: {
          findFirst: ffmOrderItemFindFirst,
          updateMany: ffmOrderItemUpdateMany,
          create: ffmOrderItemCreate,
        },
      }),
    );
  });

  it("returns 409 Conflict when optimistic version check fails due to concurrent split", async () => {
    ffmOrderItemFindFirst.mockResolvedValue({
      id: "item-1",
      tenantId: "tenant-1",
      orderId: "order-1",
      quantity: 2,
      version: 3,
      order: { orderCode: "#TM1001", items: [{ lineIndex: 0 }] },
    });
    ffmOrderItemUpdateMany.mockResolvedValue({ count: 0 });

    const req = new Request("http://localhost/api/fulfillment/items/item-1/split", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ splitQuantity: 1 }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: "item-1" }) });
    expect(res.status).toBe(409);
    expect(ffmOrderItemUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "item-1", tenantId: "tenant-1", version: 3 },
      }),
    );
    expect(ffmOrderItemCreate).not.toHaveBeenCalled();
    expect(recordFulfillmentAudit).not.toHaveBeenCalled();
  });

  it("splits atomically and increments version when optimistic lock succeeds", async () => {
    ffmOrderItemFindFirst.mockResolvedValue({
      id: "item-1",
      tenantId: "tenant-1",
      orderId: "order-1",
      quantity: 3,
      version: 1,
      shopifyLineItemId: "li-1",
      itemTitle: "Tee - Black / M",
      parsedTitle: "Tee",
      color: "Black",
      size: "M",
      sku: "SKU-1",
      imageUrl: null,
      personalizeText: null,
      productType: null,
      frontDesignUrl: null,
      backDesignUrl: null,
      mockupFrontUrl: null,
      mockupBackUrl: null,
      order: { orderCode: "#TM1001", items: [{ lineIndex: 0 }, { lineIndex: 2 }] },
    });
    ffmOrderItemUpdateMany.mockResolvedValue({ count: 1 });
    ffmOrderItemCreate.mockResolvedValue({ id: "item-2" });

    const req = new Request("http://localhost/api/fulfillment/items/item-1/split", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ splitQuantity: 1 }),
    });

    const res = await POST(req, { params: Promise.resolve({ id: "item-1" }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      originalItemId: "item-1",
      newItemId: "item-2",
    });
    expect(ffmOrderItemCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          lineIndex: 3,
          quantity: 1,
          splitFromItemId: "item-1",
        }),
      }),
    );
  });
});
