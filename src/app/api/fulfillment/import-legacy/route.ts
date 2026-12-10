import { NextResponse } from "next/server";
import { z } from "zod";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { importLegacyFfmMonth } from "@/lib/fulfillment/legacy-import";

const importSchema = z.object({
  month: z.number().int().min(1).max(12),
  year: z.number().int().min(2024).max(2030).optional(),
  storeCode: z.string().max(20).optional(),
});

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = importSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Tham số import không hợp lệ.", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const result = await importLegacyFfmMonth({
      tenantId: auth.session.tenantId,
      userId: auth.session.userId,
      month: parsed.data.month,
      year: parsed.data.year ?? 2026,
      storeCode: parsed.data.storeCode || undefined,
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.legacy_import.completed",
      resourceType: "ffm_order",
      metadata: {
        orderMonth: result.orderMonth,
        storeCode: parsed.data.storeCode || "ALL",
        totalOrdersCreated: result.totalOrdersCreated,
        totalItemsCreated: result.totalItemsCreated,
        totalSkipped: result.totalSkipped,
      },
      request,
    });

    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Lỗi import dữ liệu từ Sheet FFM 2026." },
      { status: 500 },
    );
  }
}
