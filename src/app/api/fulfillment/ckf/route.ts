import { NextResponse } from "next/server";
import { z } from "zod";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { commitCkfPush, previewCkfPush } from "@/lib/fulfillment/ckf-push";
import { FulfillmentLockError } from "@/lib/fulfillment/lock";

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("preview"),
    storeCode: z.string().min(1),
    scanDays: z.number().int().min(0).max(60).optional(),
  }),
  z.object({
    action: z.literal("commit"),
    batchId: z.string().min(1),
    overrides: z
      .record(
        z.string(),
        z.object({
          productType: z.string().optional(),
          designLink: z.string().optional(),
          mockupLink: z.string().optional(),
          customerNote: z.string().optional(),
        }),
      )
      .optional(),
  }),
]);

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Yêu cầu CKF Push không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    if (parsed.data.action === "preview") {
      const result = await previewCkfPush({
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        storeCode: parsed.data.storeCode,
        scanDays: parsed.data.scanDays,
      });
      return NextResponse.json(result);
    }

    const result = await commitCkfPush({
      tenantId: auth.session.tenantId,
      userId: auth.session.userId,
      batchId: parsed.data.batchId,
      overrides: parsed.data.overrides,
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.ckf.pushed",
      resourceType: "ffm_preview_batch",
      resourceId: parsed.data.batchId,
      metadata: result,
      request,
    });

    return NextResponse.json(result);
  } catch (err) {
    const status = err instanceof FulfillmentLockError ? 423 : 400;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Lỗi CKF Push." },
      { status },
    );
  }
}
