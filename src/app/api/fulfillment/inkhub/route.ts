import { NextResponse } from "next/server";
import { z } from "zod";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { commitInkhubSync, previewInkhubSync } from "@/lib/fulfillment/inkhub-sync";
import { FulfillmentLockError } from "@/lib/fulfillment/lock";

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("preview"),
    rawText: z.string().optional(),
    daysBack: z.number().int().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("commit"),
    batchId: z.string().min(1),
  }),
]);

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Yêu cầu InkHub Sync không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    if (parsed.data.action === "preview") {
      const result = await previewInkhubSync({
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        rawText: parsed.data.rawText,
        daysBack: parsed.data.daysBack,
      });
      return NextResponse.json(result);
    }

    const result = await commitInkhubSync({
      tenantId: auth.session.tenantId,
      userId: auth.session.userId,
      batchId: parsed.data.batchId,
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.inkhub.committed",
      resourceType: "ffm_preview_batch",
      resourceId: parsed.data.batchId,
      metadata: result,
      request,
    });

    return NextResponse.json(result);
  } catch (err) {
    const status = err instanceof FulfillmentLockError ? 423 : 400;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Lỗi đối soát InkHub." },
      { status },
    );
  }
}
