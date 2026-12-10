import type { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import type { Feature } from "@/lib/auth/roles";

export interface AuthedFulfillmentSession {
  userId: string;
  tenantId: string;
  role: string;
  email: string;
}

export async function requireFulfillmentAccess(
  feature: Feature = "fulfillment_hub",
): Promise<
  { ok: true; session: AuthedFulfillmentSession } | { ok: false; response: NextResponse }
> {
  const { session, response } = await requireFeature(feature);
  if (response || !session) {
    return {
      ok: false,
      response: response ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    };
  }
  return {
    ok: true,
    session: {
      userId: session.id,
      tenantId: session.tenantId,
      role: session.role,
      email: session.email,
    },
  };
}

export async function recordFulfillmentAudit(params: {
  tenantId: string;
  actorUserId: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  metadata?: Record<string, unknown>;
  request?: Request;
}): Promise<void> {
  const reqInfo = params.request ? getRequestInfo(params.request) : {};
  await logAudit({
    tenantId: params.tenantId,
    actorUserId: params.actorUserId,
    action: params.action,
    resourceType: params.resourceType,
    resourceId: params.resourceId,
    metadata: params.metadata as Prisma.InputJsonValue | undefined,
    ...reqInfo,
  }).catch(() => {});
}
