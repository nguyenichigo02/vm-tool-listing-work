import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import {
  getAutoQueueCredentialsStatus,
  saveAutoQueueCredentials,
} from "@/lib/auto-queue/credentials";

const saveCredentialsSchema = z.object({
  larkAppId: z.string().max(120).optional(),
  larkAppSecret: z.string().max(256).optional(),
  trelloApiKey: z.string().max(256).optional(),
  trelloToken: z.string().max(512).optional(),
});

export async function GET() {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const status = await getAutoQueueCredentialsStatus(session.tenantId);
  return NextResponse.json(status);
}

export async function POST(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => null);
  const parsed = saveCredentialsSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu cấu hình không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const status = await saveAutoQueueCredentials(session.tenantId, session.id, parsed.data);

    await logAudit({
      tenantId: session.tenantId,
      actorUserId: session.id,
      action: "auto_queue.credentials_updated",
      resourceType: "tenant",
      resourceId: session.tenantId,
      metadata: {
        isLarkConfigured: status.isLarkConfigured,
        isTrelloConfigured: status.isTrelloConfigured,
        updatedFields: Object.entries(parsed.data)
          .filter(([, val]) => typeof val === "string" && val.trim().length > 0)
          .map(([key]) => key),
      },
      ...getRequestInfo(request),
    });

    return NextResponse.json(status);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Không thể lưu cấu hình Lark/Trello" },
      { status: 500 },
    );
  }
}
