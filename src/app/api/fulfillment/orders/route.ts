import { FfmIssueTag, FfmItemStatus, FfmOrderKind, type Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { ensureFulfillmentDefaults } from "@/lib/fulfillment/bootstrap";
import {
  extractOrderNumberInt,
  normalizeOrderCode,
  parseItemTitle,
  toLosAngelesMonth,
} from "@/lib/fulfillment/normalize";

const createOrderSchema = z.object({
  storeCode: z
    .string()
    .min(1)
    .transform((v) => v.trim().toUpperCase()),
  orderCode: z.string().min(1).max(60).trim(),
  manualOrderCode: z.string().max(60).optional(),
  originalOrderCode: z.string().max(60).optional(),
  orderKind: z.nativeEnum(FfmOrderKind).default(FfmOrderKind.MANUAL),
  orderDate: z.string().optional(),
  customerName: z.string().min(1).max(160).trim(),
  customerEmail: z.string().max(160).optional(),
  phone: z.string().max(60).optional(),
  countryCode: z.string().max(16).default("US"),
  stateCode: z.string().max(40).optional(),
  address1: z.string().max(240).default(""),
  address2: z.string().max(240).optional(),
  city: z.string().max(120).default(""),
  zip: z.string().max(40).default(""),
  csNote: z.string().max(500).optional(),
  items: z
    .array(
      z.object({
        itemTitle: z.string().min(1).max(240).trim(),
        quantity: z.number().int().min(1).max(999).default(1),
        factoryCode: z.string().max(32).optional(),
        personalizeText: z.string().max(500).optional(),
        factoryNote: z.string().max(500).optional(),
      }),
    )
    .min(1),
});

export async function GET(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  await ensureFulfillmentDefaults(auth.session.tenantId);

  const url = new URL(request.url);
  const storeCode = url.searchParams.get("storeCode")?.trim().toUpperCase() || undefined;
  const orderMonth = url.searchParams.get("orderMonth")?.trim() || undefined;
  const factoryCode = url.searchParams.get("factoryCode")?.trim().toUpperCase() || undefined;
  const statusParam = url.searchParams.get("status")?.trim() || undefined;
  const sortParam = url.searchParams.get("sort")?.trim() || "priority";
  const orderKindParam = url.searchParams.get("orderKind")?.trim() as FfmOrderKind | undefined;
  const issueTagParam = url.searchParams.get("issueTag")?.trim() as FfmIssueTag | undefined;
  const search = url.searchParams.get("search")?.trim() || undefined;
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1) || 1);
  const pageSize = Math.min(
    100,
    Math.max(10, Number(url.searchParams.get("pageSize") ?? 40) || 40),
  );

  const statusFilterWhere: Prisma.FfmOrderItemWhereInput =
    statusParam === "NEEDS_FF"
      ? {
          status: {
            in: [
              FfmItemStatus.NEW,
              FfmItemStatus.ROUTED,
              FfmItemStatus.PENDING,
              FfmItemStatus.HAS_ISSUE,
            ],
          },
        }
      : statusParam === "MISSING_COST"
        ? {
            status: {
              in: [FfmItemStatus.FF_DONE, FfmItemStatus.TRACKING_UPDATED, FfmItemStatus.ROUTED],
            },
            OR: [{ totalCost: null }, { totalCost: { lte: 0 } }],
          }
        : statusParam === "MISSING_ITEM"
          ? {
              issueTag: FfmIssueTag.MISSING_ITEM_SYNC,
            }
          : statusParam && Object.values(FfmItemStatus).includes(statusParam as FfmItemStatus)
            ? { status: statusParam as FfmItemStatus }
            : {};

  const orderBy: Prisma.FfmOrderItemOrderByWithRelationInput[] =
    sortParam === "newest"
      ? [
          { order: { orderDate: "desc" } },
          { order: { orderNumberInt: "desc" } },
          { lineIndex: "asc" },
        ]
      : sortParam === "order_desc"
        ? [
            { order: { orderNumberInt: "desc" } },
            { order: { orderDate: "desc" } },
            { lineIndex: "asc" },
          ]
        : [
            { status: "asc" },
            { order: { orderDate: "desc" } },
            { order: { orderNumberInt: "desc" } },
            { lineIndex: "asc" },
          ];

  const itemWhere: Prisma.FfmOrderItemWhereInput = {
    tenantId: auth.session.tenantId,
    ...(factoryCode === "UNASSIGNED" ? { factoryCode: null } : factoryCode ? { factoryCode } : {}),
    ...statusFilterWhere,
    ...(issueTagParam && Object.values(FfmIssueTag).includes(issueTagParam)
      ? { issueTag: issueTagParam }
      : {}),
    order: {
      tenantId: auth.session.tenantId,
      ...(storeCode ? { storeCode } : {}),
      ...(orderMonth ? { orderMonth } : {}),
      ...(orderKindParam && Object.values(FfmOrderKind).includes(orderKindParam)
        ? { orderKind: orderKindParam }
        : {}),
    },
    ...(search
      ? {
          OR: [
            { itemTitle: { contains: search, mode: "insensitive" } },
            { trackingNumber: { contains: search, mode: "insensitive" } },
            { factoryNote: { contains: search, mode: "insensitive" } },
            { personalizeText: { contains: search, mode: "insensitive" } },
            {
              order: {
                OR: [
                  { orderCode: { contains: search, mode: "insensitive" } },
                  { manualOrderCode: { contains: search, mode: "insensitive" } },
                  { originalOrderCode: { contains: search, mode: "insensitive" } },
                  { customerName: { contains: search, mode: "insensitive" } },
                  { csNote: { contains: search, mode: "insensitive" } },
                ],
              },
            },
          ],
        }
      : {}),
  };

  const [total, items, statusCounts, months, missingCostCount, missingItemCount] =
    await Promise.all([
      prisma.ffmOrderItem.count({ where: itemWhere }),
      prisma.ffmOrderItem.findMany({
        where: itemWhere,
        include: {
          order: {
            include: {
              items: {
                select: { id: true, quantity: true, status: true, totalCost: true },
              },
            },
          },
          factory: { select: { id: true, code: true, label: true, colorHex: true } },
        },
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.ffmOrderItem.groupBy({
        by: ["status"],
        where: {
          tenantId: auth.session.tenantId,
          order: {
            tenantId: auth.session.tenantId,
            ...(storeCode ? { storeCode } : {}),
            ...(orderMonth ? { orderMonth } : {}),
          },
        },
        _count: { _all: true },
      }),
      prisma.ffmOrder.findMany({
        where: { tenantId: auth.session.tenantId },
        select: { orderMonth: true },
        distinct: ["orderMonth"],
        orderBy: { orderMonth: "desc" },
        take: 24,
      }),
      prisma.ffmOrderItem.count({
        where: {
          tenantId: auth.session.tenantId,
          status: {
            in: [FfmItemStatus.FF_DONE, FfmItemStatus.TRACKING_UPDATED, FfmItemStatus.ROUTED],
          },
          OR: [{ totalCost: null }, { totalCost: { lte: 0 } }],
          order: {
            tenantId: auth.session.tenantId,
            ...(storeCode ? { storeCode } : {}),
            ...(orderMonth ? { orderMonth } : {}),
          },
        },
      }),
      prisma.ffmOrderItem.count({
        where: {
          tenantId: auth.session.tenantId,
          issueTag: FfmIssueTag.MISSING_ITEM_SYNC,
          order: {
            tenantId: auth.session.tenantId,
            ...(storeCode ? { storeCode } : {}),
            ...(orderMonth ? { orderMonth } : {}),
          },
        },
      }),
    ]);

  const countsByStatus: Record<string, number> = {};
  for (const sc of statusCounts) {
    countsByStatus[sc.status] = sc._count._all;
  }

  const enrichedItems = items.map((it) => {
    const siblings = it.order.items.filter((s) => s.status !== FfmItemStatus.CANCELLED);
    const activeQty = siblings.reduce((sum, s) => sum + (s.quantity || 1), 0);
    const expectedQty = it.order.shopifyTotalQty ?? activeQty;
    const doneQty = siblings
      .filter(
        (s) => s.status === FfmItemStatus.FF_DONE || s.status === FfmItemStatus.TRACKING_UPDATED,
      )
      .reduce((sum, s) => sum + (s.quantity || 1), 0);
    const orderTotalCost =
      Math.round(siblings.reduce((sum, s) => sum + Number(s.totalCost ?? 0), 0) * 100) / 100;

    return {
      ...it,
      baseCost: it.baseCost !== null ? Number(it.baseCost) : null,
      shippingCost: it.shippingCost !== null ? Number(it.shippingCost) : null,
      totalCost: it.totalCost !== null ? Number(it.totalCost) : null,
      order: {
        id: it.order.id,
        storeCode: it.order.storeCode,
        orderCode: it.order.orderCode,
        manualOrderCode: it.order.manualOrderCode,
        originalOrderCode: it.order.originalOrderCode,
        orderKind: it.order.orderKind,
        orderMonth: it.order.orderMonth,
        orderDate: it.order.orderDate,
        customerName: it.order.customerName,
        countryCode: it.order.countryCode,
        stateCode: it.order.stateCode,
        city: it.order.city,
        zip: it.order.zip,
        csNote: it.order.csNote,
        shopifyTotalQty: it.order.shopifyTotalQty,
        expectedQty,
        doneQty,
        orderTotalCost,
        siblingCount: siblings.length,
      },
    };
  });

  return NextResponse.json({
    total,
    page,
    pageSize,
    items: enrichedItems,
    countsByStatus,
    missingCostCount,
    missingItemCount,
    availableMonths: months.map((m) => m.orderMonth),
  });
}

export async function POST(request: Request) {
  const auth = await requireFulfillmentAccess("fulfillment_hub");
  if (!auth.ok) return auth.response;

  await ensureFulfillmentDefaults(auth.session.tenantId);

  const body = await request.json().catch(() => null);
  const parsed = createOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu đơn hàng không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const cfg = await prisma.ffmStoreConfig.findUnique({
    where: {
      tenantId_code: { tenantId: auth.session.tenantId, code: parsed.data.storeCode },
    },
  });
  if (!cfg) {
    return NextResponse.json(
      { error: `Không tìm thấy store ${parsed.data.storeCode}.` },
      { status: 404 },
    );
  }

  const factories = await prisma.ffmFactory.findMany({
    where: { tenantId: auth.session.tenantId },
  });
  const factoryByCode = new Map(factories.map((f) => [f.code, f]));

  const orderDate = parsed.data.orderDate ? new Date(parsed.data.orderDate) : new Date();
  const orderCodeNorm = normalizeOrderCode(parsed.data.orderCode);

  try {
    const order = await prisma.ffmOrder.create({
      data: {
        tenantId: auth.session.tenantId,
        storeConfigId: cfg.id,
        storeCode: cfg.code,
        orderCode: parsed.data.orderCode,
        orderCodeNorm,
        orderNumberInt: extractOrderNumberInt(parsed.data.orderCode),
        manualOrderCode: parsed.data.manualOrderCode?.trim() || null,
        originalOrderCode: parsed.data.originalOrderCode?.trim() || null,
        orderKind: parsed.data.orderKind,
        orderMonth: toLosAngelesMonth(orderDate),
        orderDate,
        customerName: parsed.data.customerName,
        customerEmail: parsed.data.customerEmail?.trim() || null,
        phone: parsed.data.phone?.trim() || null,
        countryCode: parsed.data.countryCode,
        stateCode: parsed.data.stateCode?.trim() || null,
        address1: parsed.data.address1,
        address2: parsed.data.address2?.trim() || null,
        city: parsed.data.city,
        zip: parsed.data.zip,
        csNote: parsed.data.csNote?.trim() || null,
        createdBy: auth.session.userId,
        items: {
          create: parsed.data.items.map((item, idx) => {
            const p = parseItemTitle(item.itemTitle);
            const fac = item.factoryCode
              ? (factoryByCode.get(item.factoryCode.toUpperCase()) ?? null)
              : null;
            return {
              tenantId: auth.session.tenantId,
              lineIndex: idx,
              factoryId: fac?.id ?? null,
              factoryCode: fac?.code ?? null,
              status: fac ? FfmItemStatus.ROUTED : FfmItemStatus.NEW,
              itemTitle: item.itemTitle,
              parsedTitle: p.parsedTitle,
              color: p.color,
              size: p.size,
              quantity: item.quantity,
              personalizeText: item.personalizeText?.trim() || null,
              factoryNote: item.factoryNote?.trim() || null,
              updatedBy: auth.session.userId,
            };
          }),
        },
      },
      include: { items: true },
    });

    await recordFulfillmentAudit({
      tenantId: auth.session.tenantId,
      actorUserId: auth.session.userId,
      action: "ffm.order.created",
      resourceType: "ffm_order",
      resourceId: order.id,
      metadata: {
        storeCode: order.storeCode,
        orderCode: order.orderCode,
        orderKind: order.orderKind,
      },
      request,
    });

    return NextResponse.json({ order }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Không thể tạo đơn (có thể trùng mã đơn)." },
      { status: 400 },
    );
  }
}
