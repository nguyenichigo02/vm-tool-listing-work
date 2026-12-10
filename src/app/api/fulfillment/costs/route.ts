import { NextResponse } from "next/server";
import { z } from "zod";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import {
  getMonthlyCostReport,
  reconcileAllFulfillmentSources,
  syncCkfCostsFromSheet,
  syncInkhubLiveToFfm,
  syncMerchizeCostsFromApi,
} from "@/lib/fulfillment/cost-sync";

const syncCostSchema = z.object({
  source: z.enum(["inkhub_live", "ckf_sheet", "merchize_api", "reconcile_all"]),
  orderMonth: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
  storeCode: z.string().max(20).optional(),
  daysBack: z.number().int().min(1).max(60).optional(),
});

export async function GET(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const now = new Date();
  const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const orderMonth = url.searchParams.get("orderMonth")?.trim() || defaultMonth;
  const storeCode = url.searchParams.get("storeCode")?.trim().toUpperCase() || undefined;

  try {
    const report = await getMonthlyCostReport({
      tenantId: auth.session.tenantId,
      orderMonth,
      storeCode,
    });
    return NextResponse.json(report);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Lỗi tải báo cáo Cost." },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = syncCostSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Tham số đồng bộ không hợp lệ.", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const now = new Date();
    const orderMonth =
      parsed.data.orderMonth ||
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

    let result: unknown;
    if (parsed.data.source === "reconcile_all") {
      result = await reconcileAllFulfillmentSources({
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        orderMonth,
        daysBack: parsed.data.daysBack ?? 30,
        storeCode: parsed.data.storeCode,
      });
    } else if (parsed.data.source === "inkhub_live") {
      result = await syncInkhubLiveToFfm({
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        daysBack: parsed.data.daysBack ?? 21,
        storeCode: parsed.data.storeCode,
      });
    } else if (parsed.data.source === "ckf_sheet") {
      result = await syncCkfCostsFromSheet({
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        storeCode: parsed.data.storeCode,
      });
    } else {
      result = await syncMerchizeCostsFromApi({
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        orderMonth,
        storeCode: parsed.data.storeCode,
      });
    }

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: `ffm.sync.${parsed.data.source}`,
      resourceType: "ffm_order_item",
      metadata: {
        source: parsed.data.source,
        orderMonth,
        storeCode: parsed.data.storeCode ?? "ALL",
      },
      request,
    });

    return NextResponse.json({ ok: true, source: parsed.data.source, result });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Lỗi đồng bộ dữ liệu." },
      { status: 500 },
    );
  }
}
