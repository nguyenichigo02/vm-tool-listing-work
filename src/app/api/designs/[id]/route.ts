/**
 * GET /api/designs/:id — detail
 * PATCH /api/designs/:id — rename design
 * DELETE /api/designs/:id — soft delete
 */

import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  const design = await prisma.design.findFirst({
    where: { id, tenantId: session.tenantId },
  });

  if (!design) {
    return NextResponse.json({ error: "Design not found" }, { status: 404 });
  }

  const storage = getStorage();

  return NextResponse.json({
    ...design,
    storagePath: design.assetRetentionState === "RETAINED" ? design.storagePath : "",
    previewPath: design.assetRetentionState === "RETAINED" ? design.previewPath : null,
    previewUrl:
      design.assetRetentionState === "RETAINED" && design.previewPath
        ? storage.getPublicUrl(design.previewPath)
        : null,
    originalUrl:
      design.assetRetentionState === "RETAINED" ? storage.getPublicUrl(design.storagePath) : null,
  });
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { name?: string };
  const nextName = typeof body.name === "string" ? body.name.trim() : "";
  if (!nextName || nextName.length > 200) {
    return NextResponse.json(
      { error: "Tên design không hợp lệ (1-200 ký tự)." },
      { status: 400 },
    );
  }

  const design = await prisma.design.findFirst({
    where: { id, tenantId: session.tenantId, status: "ACTIVE", deletedAt: null },
    select: { id: true, name: true },
  });
  if (!design) {
    return NextResponse.json({ error: "Design not found" }, { status: 404 });
  }

  const updated = await prisma.design.update({
    where: { id },
    data: { name: nextName },
    select: { id: true, name: true },
  });

  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.id,
    action: "design.renamed",
    resourceType: "design",
    resourceId: id,
    metadata: { from: design.name, to: nextName },
  });

  return NextResponse.json({ design: updated });
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;

  const design = await prisma.design.findFirst({
    where: { id, tenantId: session.tenantId },
    include: { usages: true },
  });

  if (!design) {
    return NextResponse.json({ error: "Design not found" }, { status: 404 });
  }

  if (design.status === "DELETED") {
    return NextResponse.json({ error: "Design đã bị xóa" }, { status: 400 });
  }

  if (design.assetRetentionState !== "RETAINED") {
    return NextResponse.json(
      { error: "Design này đã được dọn asset và chỉ còn metadata listing." },
      { status: 409 },
    );
  }

  // Block delete if design is used in active listings
  if (design.usages.length > 0) {
    return NextResponse.json(
      { error: "Design đang được sử dụng trong listing. Không thể xóa." },
      { status: 409 },
    );
  }

  // Soft delete
  await prisma.design.update({
    where: { id },
    data: { status: "DELETED", deletedAt: new Date() },
  });

  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.id,
    action: "design.deleted",
    resourceType: "design",
    resourceId: id,
    metadata: { name: design.name },
  });

  return NextResponse.json({ success: true });
}
