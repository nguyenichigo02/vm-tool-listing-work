import { FfmIssueTag, FfmItemStatus, FfmOrderKind, type Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { recordFulfillmentAudit, requireFulfillmentAccess } from "@/lib/fulfillment/auth";
import { ensureFulfillmentDefaults } from "@/lib/fulfillment/bootstrap";
import { extractMergedIntoOrderNorm } from "@/lib/fulfillment/cost-sync";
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

  const needsFfStatuses: FfmItemStatus[] = [
    FfmItemStatus.NEW,
    FfmItemStatus.ROUTED,
    FfmItemStatus.PENDING,
    FfmItemStatus.HAS_ISSUE,
  ];

  const statusFilterWhere: Prisma.FfmOrderItemWhereInput =
    statusParam === "NEEDS_FF"
      ? {
          status: { in: needsFfStatuses },
        }
      : statusParam === "MISSING_COST"
        ? {
            status: {
              in: [FfmItemStatus.FF_DONE, FfmItemStatus.TRACKING_UPDATED, FfmItemStatus.ROUTED],
            },
            AND: [
              { OR: [{ totalCost: null }, { totalCost: { lte: 0 } }] },
              { OR: [{ costSource: null }, { costSource: { not: "MERGED_PLACEHOLDER" } }] },
            ],
          }
        : statusParam === "MISSING_ITEM"
          ? {
              issueTag: FfmIssueTag.MISSING_ITEM_SYNC,
            }
          : statusParam && Object.values(FfmItemStatus).includes(statusParam as FfmItemStatus)
            ? { status: statusParam as FfmItemStatus }
            : {};

  const orderByOrder: Prisma.FfmOrderOrderByWithRelationInput[] =
    sortParam === "order_desc"
      ? [{ orderNumberInt: "desc" }, { orderDate: "desc" }, { createdAt: "desc" }]
      : sortParam === "oldest"
        ? [{ orderDate: "asc" }, { orderNumberInt: "asc" }, { createdAt: "asc" }]
        : [{ orderDate: "desc" }, { orderNumberInt: "desc" }, { createdAt: "desc" }];

  const itemMatchWhere: Prisma.FfmOrderItemWhereInput = {
    tenantId: auth.session.tenantId,
    ...(factoryCode === "UNASSIGNED" ? { factoryCode: null } : factoryCode ? { factoryCode } : {}),
    ...statusFilterWhere,
    ...(issueTagParam && Object.values(FfmIssueTag).includes(issueTagParam)
      ? { issueTag: issueTagParam }
      : {}),
  };

  // Hide child orders whose active items are ALL merged into another parent order
  // (e.g. #TM39575 merged into #TM39572); their items are folded directly inside the parent card.
  // IMPORTANT: Do NOT use Prisma `items: { every: { OR: [..., { factoryNote: { contains: ... } }] } }`
  // because PostgreSQL three-valued logic evaluates `NOT (FALSE OR NULL)` as `NULL` (not `TRUE`),
  // which makes `every` match every brand-new order whose items have `factoryNote IS NULL` and hides them!
  const notFullyMergedChildWhere: Prisma.FfmOrderWhereInput = {
    OR: [
      { items: { none: { status: { not: FfmItemStatus.CANCELLED } } } },
      {
        items: {
          some: {
            status: { not: FfmItemStatus.CANCELLED },
            factoryNote: null,
          },
        },
      },
      {
        items: {
          some: {
            status: { not: FfmItemStatus.CANCELLED },
            factoryNote: { not: null },
            NOT: { factoryNote: { contains: "Gộp vào:", mode: "insensitive" } },
          },
        },
      },
    ],
  };

  // If the user searches for a merged child order (e.g. "TM39575"), resolve its parent
  // orderCodeNorm ("TM39572") so the parent card containing the folded item is returned.
  let mergedSearchParentCodes: string[] = [];
  if (search) {
    const matchedMergedChildren = await prisma.ffmOrder.findMany({
      where: {
        tenantId: auth.session.tenantId,
        ...(storeCode ? { storeCode } : {}),
        items: {
          some: {
            factoryNote: { contains: "Gộp vào:", mode: "insensitive" },
          },
        },
        OR: [
          { orderCode: { contains: search, mode: "insensitive" } },
          { customerName: { contains: search, mode: "insensitive" } },
          {
            items: {
              some: {
                OR: [
                  { itemTitle: { contains: search, mode: "insensitive" } },
                  { trackingNumber: { contains: search, mode: "insensitive" } },
                  { factoryNote: { contains: search, mode: "insensitive" } },
                ],
              },
            },
          },
        ],
      },
      select: { items: { select: { factoryNote: true } } },
      take: 30,
    });
    const parentNormSet = new Set<string>();
    for (const ch of matchedMergedChildren) {
      for (const it of ch.items) {
        const pNorm = extractMergedIntoOrderNorm(it.factoryNote);
        if (pNorm) parentNormSet.add(pNorm);
      }
    }
    mergedSearchParentCodes = Array.from(parentNormSet);
  }

  const orderWhere: Prisma.FfmOrderWhereInput = {
    tenantId: auth.session.tenantId,
    ...(storeCode ? { storeCode } : {}),
    ...(orderMonth ? { orderMonth } : {}),
    ...(orderKindParam && Object.values(FfmOrderKind).includes(orderKindParam)
      ? { orderKind: orderKindParam }
      : {}),
    AND: [notFullyMergedChildWhere],
    items: { some: itemMatchWhere },
    ...(search
      ? {
          OR: [
            { orderCode: { contains: search, mode: "insensitive" } },
            { manualOrderCode: { contains: search, mode: "insensitive" } },
            { originalOrderCode: { contains: search, mode: "insensitive" } },
            ...(mergedSearchParentCodes.length > 0
              ? [{ orderCodeNorm: { in: mergedSearchParentCodes } }]
              : []),
            { customerName: { contains: search, mode: "insensitive" } },
            { csNote: { contains: search, mode: "insensitive" } },
            {
              items: {
                some: {
                  OR: [
                    { itemTitle: { contains: search, mode: "insensitive" } },
                    { trackingNumber: { contains: search, mode: "insensitive" } },
                    { factoryNote: { contains: search, mode: "insensitive" } },
                    { personalizeText: { contains: search, mode: "insensitive" } },
                  ],
                },
              },
            },
          ],
        }
      : {}),
  };

  const orderInclude = {
    items: {
      orderBy: { lineIndex: "asc" as const },
      include: {
        factory: { select: { id: true, code: true, label: true, colorHex: true } },
      },
    },
  };

  // When viewing "All orders" (or MISSING_COST) with sort=priority, put orders that still
  // have unfinished items ahead of completed/cancelled orders, preserving newest-first order
  // inside each bucket without splitting multi-item orders or shuffling NEW vs ROUTED.
  const useTwoBucketPriority =
    sortParam === "priority" && (!statusParam || statusParam === "MISSING_COST");

  const skip = (page - 1) * pageSize;

  const fetchPagedOrders = async () => {
    if (!useTwoBucketPriority) {
      return prisma.ffmOrder.findMany({
        where: orderWhere,
        include: orderInclude,
        orderBy: orderByOrder,
        skip,
        take: pageSize,
      });
    }

    const activeBucketWhere: Prisma.FfmOrderWhereInput = {
      AND: [orderWhere, { items: { some: { status: { in: needsFfStatuses } } } }],
    };
    const doneBucketWhere: Prisma.FfmOrderWhereInput = {
      AND: [orderWhere, { items: { none: { status: { in: needsFfStatuses } } } }],
    };

    const activeCount = await prisma.ffmOrder.count({ where: activeBucketWhere });
    if (skip + pageSize <= activeCount) {
      return prisma.ffmOrder.findMany({
        where: activeBucketWhere,
        include: orderInclude,
        orderBy: orderByOrder,
        skip,
        take: pageSize,
      });
    }
    if (skip >= activeCount) {
      return prisma.ffmOrder.findMany({
        where: doneBucketWhere,
        include: orderInclude,
        orderBy: orderByOrder,
        skip: skip - activeCount,
        take: pageSize,
      });
    }

    const activeTake = activeCount - skip;
    const doneTake = pageSize - activeTake;
    const [activeOrders, doneOrders] = await Promise.all([
      prisma.ffmOrder.findMany({
        where: activeBucketWhere,
        include: orderInclude,
        orderBy: orderByOrder,
        skip,
        take: activeTake,
      }),
      prisma.ffmOrder.findMany({
        where: doneBucketWhere,
        include: orderInclude,
        orderBy: orderByOrder,
        skip: 0,
        take: doneTake,
      }),
    ]);
    return [...activeOrders, ...doneOrders];
  };

  const [total, orders, statusCounts, months, missingCostCount, missingItemCount] =
    await Promise.all([
      prisma.ffmOrder.count({ where: orderWhere }),
      fetchPagedOrders(),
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
          AND: [
            { OR: [{ totalCost: null }, { totalCost: { lte: 0 } }] },
            { OR: [{ costSource: null }, { costSource: { not: "MERGED_PLACEHOLDER" } }] },
          ],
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

  const matchesItemFilter = (it: (typeof orders)[number]["items"][number]): boolean => {
    if (factoryCode === "UNASSIGNED" && it.factoryCode !== null) return false;
    if (factoryCode && factoryCode !== "UNASSIGNED" && it.factoryCode !== factoryCode) {
      return false;
    }
    if (issueTagParam && Object.values(FfmIssueTag).includes(issueTagParam)) {
      if (it.issueTag !== issueTagParam) return false;
    }
    if (statusParam === "NEEDS_FF") {
      if (!needsFfStatuses.includes(it.status)) return false;
    } else if (statusParam === "MISSING_COST") {
      if (it.costSource === "MERGED_PLACEHOLDER") return false;
      const eligible =
        it.status === FfmItemStatus.FF_DONE ||
        it.status === FfmItemStatus.TRACKING_UPDATED ||
        it.status === FfmItemStatus.ROUTED;
      if (!eligible || (it.totalCost !== null && Number(it.totalCost) > 0)) return false;
    } else if (statusParam === "MISSING_ITEM") {
      if (it.issueTag !== FfmIssueTag.MISSING_ITEM_SYNC) return false;
    } else if (statusParam && Object.values(FfmItemStatus).includes(statusParam as FfmItemStatus)) {
      if (it.status !== statusParam) return false;
    }
    return true;
  };

  // Load any merged child orders (e.g. #TM39575 -> #TM39572) whose target parent is on this page
  // so their items fold cleanly into the parent order card with `Order ID: TM39575` badge.
  const pageStoreCodes = Array.from(new Set(orders.map((o) => o.storeCode)));
  const pageParentKeys = new Set(orders.map((o) => `${o.storeCode}::${o.orderCodeNorm}`));
  const mergedChildrenByParentKey = new Map<
    string,
    Array<{
      childOrderId: string;
      childOrderCode: string;
      item: (typeof orders)[number]["items"][number];
    }>
  >();

  if (pageStoreCodes.length > 0) {
    const mergedChildren = await prisma.ffmOrder.findMany({
      where: {
        tenantId: auth.session.tenantId,
        storeCode: { in: pageStoreCodes },
        items: {
          some: {
            status: { not: FfmItemStatus.CANCELLED },
            factoryNote: { contains: "Gộp vào:", mode: "insensitive" },
          },
        },
      },
      include: orderInclude,
    });

    for (const child of mergedChildren) {
      for (const it of child.items) {
        if (it.status === FfmItemStatus.CANCELLED) continue;
        const parentNorm = extractMergedIntoOrderNorm(it.factoryNote);
        if (!parentNorm) continue;
        const key = `${child.storeCode}::${parentNorm}`;
        if (!pageParentKeys.has(key)) continue;
        const list = mergedChildrenByParentKey.get(key) ?? [];
        list.push({
          childOrderId: child.id,
          childOrderCode: child.orderCode,
          item: it,
        });
        mergedChildrenByParentKey.set(key, list);
      }
    }
  }

  const enrichedItems = orders.flatMap((ord) => {
    const mergedEntries =
      mergedChildrenByParentKey.get(`${ord.storeCode}::${ord.orderCodeNorm}`) ?? [];
    const mergedItemsOnly = mergedEntries.map((e) => e.item);
    const ownActive = ord.items.filter((s) => s.status !== FfmItemStatus.CANCELLED);
    const allSiblings = [...ownActive, ...mergedItemsOnly];
    const ownActiveQty = ownActive.reduce((sum, s) => sum + (s.quantity || 1), 0);
    const mergedQty = mergedItemsOnly.reduce((sum, s) => sum + (s.quantity || 1), 0);
    const expectedQty = (ord.shopifyTotalQty ?? ownActiveQty) + mergedQty;
    const doneQty = allSiblings
      .filter(
        (s) => s.status === FfmItemStatus.FF_DONE || s.status === FfmItemStatus.TRACKING_UPDATED,
      )
      .reduce((sum, s) => sum + (s.quantity || 1), 0);
    const orderTotalCost =
      Math.round(allSiblings.reduce((sum, s) => sum + Number(s.totalCost ?? 0), 0) * 100) / 100;

    const orderSummary = {
      id: ord.id,
      storeCode: ord.storeCode,
      orderCode: ord.orderCode,
      manualOrderCode: ord.manualOrderCode,
      originalOrderCode: ord.originalOrderCode,
      orderKind: ord.orderKind,
      orderMonth: ord.orderMonth,
      orderDate: ord.orderDate,
      customerName: ord.customerName,
      countryCode: ord.countryCode,
      stateCode: ord.stateCode,
      city: ord.city,
      zip: ord.zip,
      csNote: ord.csNote,
      shopifyTotalQty: ord.shopifyTotalQty,
      expectedQty,
      doneQty,
      orderTotalCost,
      siblingCount: allSiblings.length,
    };

    const visibleOwnItems = ord.items.filter(matchesItemFilter).map((it) => ({
      ...it,
      baseCost: it.baseCost !== null ? Number(it.baseCost) : null,
      shippingCost: it.shippingCost !== null ? Number(it.shippingCost) : null,
      totalCost: it.totalCost !== null ? Number(it.totalCost) : null,
      mergedFromOrderId: null as string | null,
      mergedFromOrderCode: null as string | null,
      order: orderSummary,
    }));

    const visibleMergedItems = mergedEntries
      .filter((e) => matchesItemFilter(e.item))
      .map((e) => ({
        ...e.item,
        baseCost: e.item.baseCost !== null ? Number(e.item.baseCost) : null,
        shippingCost: e.item.shippingCost !== null ? Number(e.item.shippingCost) : null,
        totalCost: e.item.totalCost !== null ? Number(e.item.totalCost) : null,
        mergedFromOrderId: e.childOrderId,
        mergedFromOrderCode: e.childOrderCode,
        order: orderSummary,
      }));

    return [...visibleOwnItems, ...visibleMergedItems];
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
