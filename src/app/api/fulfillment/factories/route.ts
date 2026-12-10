import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { ensureFulfillmentDefaults } from "@/lib/fulfillment/bootstrap";

const createFactorySchema = z.object({
  code: z
    .string()
    .min(2)
    .max(32)
    .transform((v) =>
      v
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_]+/g, "_"),
    ),
  label: z.string().min(1).max(64).trim(),
  sheetLabel: z.string().min(1).max(64).trim(),
  aliases: z.array(z.string().trim().min(1)).default([]),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#6366f1"),
  sortOrder: z.number().int().min(0).max(999).default(10),
});

const patchFactorySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(64).trim().optional(),
  sheetLabel: z.string().min(1).max(64).trim().optional(),
  aliases: z.array(z.string().trim().min(1)).optional(),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});

export async function GET() {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  await ensureFulfillmentDefaults(auth.session.tenantId);

  const factories = await prisma.ffmFactory.findMany({
    where: { tenantId: auth.session.tenantId },
    orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
  });

  return NextResponse.json({ factories });
}

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = createFactorySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu xưởng không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const normalizedAliases = Array.from(
    new Set(
      [
        parsed.data.code.toLowerCase(),
        parsed.data.label.toLowerCase(),
        parsed.data.sheetLabel.toLowerCase(),
        ...parsed.data.aliases.map((a) => a.toLowerCase()),
      ].filter(Boolean),
    ),
  );

  try {
    const factory = await prisma.ffmFactory.create({
      data: {
        tenantId: auth.session.tenantId,
        code: parsed.data.code,
        label: parsed.data.label,
        sheetLabel: parsed.data.sheetLabel,
        aliases: normalizedAliases,
        colorHex: parsed.data.colorHex,
        sortOrder: parsed.data.sortOrder,
      },
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.factory.created",
      resourceType: "ffm_factory",
      resourceId: factory.id,
      metadata: { code: factory.code, label: factory.label },
      request,
    });

    return NextResponse.json({ factory }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Không thể tạo xưởng (có thể trùng mã)." },
      { status: 400 },
    );
  }
}

export async function PATCH(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_config");
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = patchFactorySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu cập nhật không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const existing = await prisma.ffmFactory.findFirst({
    where: { id: parsed.data.id, tenantId: auth.session.tenantId },
  });
  if (!existing) {
    return NextResponse.json({ error: "Không tìm thấy xưởng." }, { status: 404 });
  }

  const factory = await prisma.ffmFactory.update({
    where: { id: existing.id },
    data: {
      ...(parsed.data.label !== undefined ? { label: parsed.data.label } : {}),
      ...(parsed.data.sheetLabel !== undefined ? { sheetLabel: parsed.data.sheetLabel } : {}),
      ...(parsed.data.aliases !== undefined
        ? { aliases: Array.from(new Set(parsed.data.aliases.map((a) => a.toLowerCase()))) }
        : {}),
      ...(parsed.data.colorHex !== undefined ? { colorHex: parsed.data.colorHex } : {}),
      ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
      ...(parsed.data.sortOrder !== undefined ? { sortOrder: parsed.data.sortOrder } : {}),
    },
  });

  await recordFulfillmentAudit({
    tenantId: auth.session.tenantId,
    actorUserId: auth.session.userId,
    action: "ffm.factory.updated",
    resourceType: "ffm_factory",
    resourceId: factory.id,
    metadata: { code: factory.code },
    request,
  });

  return NextResponse.json({ factory });
}
