/**
 * Analytics aggregate queries
 */

import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";

type DateKeyValue = Date | string;

interface OrdersByDayRow {
  date: DateKeyValue;
  count: number;
  revenue: number;
}

interface TopDesignRow {
  listingId: string;
  listingTitle: string;
  designName: string;
  previewPath: string | null;
  orderCount: number;
  revenue: number;
}

/**
 * Dashboard summary: designs, listings, orders today, revenue today
 */
export async function getDashboardSummary(tenantId: string) {
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const [designsCount, listingsCount, ordersToday, revenueToday] = await Promise.all([
    prisma.design.count({ where: { tenantId, deletedAt: null } }),
    prisma.listing.count({ where: { tenantId, status: "ACTIVE", archivedAt: null } }),
    prisma.order.count({ where: { tenantId, createdAt: { gte: todayStart } } }),
    prisma.order.aggregate({
      where: { tenantId, createdAt: { gte: todayStart } },
      _sum: { totalUsd: true },
    }),
  ]);

  return {
    designs: designsCount,
    listings: listingsCount,
    ordersToday,
    revenueToday: revenueToday._sum.totalUsd || 0,
  };
}

/**
 * Orders by day for chart
 */
export async function getOrdersByDay(
  tenantId: string,
  from: Date,
  to: Date,
): Promise<Array<{ date: string; count: number; revenue: number }>> {
  const rows = await prisma.$queryRaw<OrdersByDayRow[]>(Prisma.sql`
    SELECT
      DATE_TRUNC('day', o.created_at)::date AS "date",
      COUNT(*)::int AS "count",
      COALESCE(SUM(o.total_usd), 0)::double precision AS "revenue"
    FROM orders o
    WHERE o.tenant_id = ${tenantId}
      AND o.created_at >= ${from}
      AND o.created_at <= ${to}
    GROUP BY 1
    ORDER BY 1 ASC
  `);

  // Group by date
  const grouped = new Map<string, { count: number; revenue: number }>();

  // Fill all dates
  const current = new Date(from);
  while (current <= to) {
    const key = current.toISOString().slice(0, 10);
    grouped.set(key, { count: 0, revenue: 0 });
    current.setDate(current.getDate() + 1);
  }

  for (const row of rows) {
    const key = dateKey(row.date);
    const existing = grouped.get(key) || { count: 0, revenue: 0 };
    existing.count += Number(row.count);
    existing.revenue += Number(row.revenue);
    grouped.set(key, existing);
  }

  return Array.from(grouped.entries()).map(([date, data]) => ({
    date,
    count: data.count,
    revenue: Math.round(data.revenue * 100) / 100,
  }));
}

/**
 * Top designs by order count
 */
export async function getTopDesigns(tenantId: string, limit = 10) {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10;
  const rows = await prisma.$queryRaw<TopDesignRow[]>(Prisma.sql`
    SELECT
      l.id AS "listingId",
      l.title AS "listingTitle",
      COALESCE(NULLIF(d.name, ''), l.title) AS "designName",
      NULLIF(d.preview_path, '') AS "previewPath",
      COUNT(*)::int AS "orderCount",
      COALESCE(SUM(o.total_usd), 0)::double precision AS "revenue"
    FROM orders o
    INNER JOIN listings l
      ON l.id = o.listing_id
     AND l.tenant_id = ${tenantId}
    LEFT JOIN wizard_drafts wd ON wd.id = l.wizard_draft_id
    LEFT JOIN designs d
      ON d.id = COALESCE(l.design_id, wd.design_id)
     AND d.tenant_id = ${tenantId}
    WHERE o.tenant_id = ${tenantId}
      AND o.listing_id IS NOT NULL
    GROUP BY l.id, l.title, d.name, d.preview_path
    ORDER BY COUNT(*) DESC, l.id ASC
    LIMIT ${safeLimit}
  `);

  return rows.map((row) => ({
    listingId: row.listingId,
    listingTitle: row.listingTitle,
    designName: row.designName,
    previewPath: row.previewPath,
    orderCount: Number(row.orderCount),
    revenue: Math.round(Number(row.revenue) * 100) / 100,
  }));
}

function dateKey(value: DateKeyValue): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/**
 * Per-design stats
 */
export async function getDesignStats(designId: string) {
  const design = await prisma.design.findUnique({
    where: { id: designId },
    select: { id: true, name: true, storagePath: true, previewPath: true, tenantId: true },
  });

  if (!design) return null;

  // Find listings directly linked to this design (handles multi-design batch drafts & pairs accurately)
  const listings = await prisma.listing.findMany({
    where: {
      tenantId: design.tenantId,
      archivedAt: null,
      OR: [
        { designId },
        { wizardDraftDesign: { designId } },
        {
          wizardDraftDesignPair: {
            OR: [{ lightDesign: { designId } }, { darkDesign: { designId } }],
          },
        },
      ],
    },
    select: { id: true, title: true, status: true, shopifyProductId: true },
  });

  const listingIds = listings.map((l) => l.id);

  // Orders for these listings (in parallel)
  const [orders, totalOrders, totalRevenue] =
    listingIds.length > 0
      ? await Promise.all([
          prisma.order.findMany({
            where: { listingId: { in: listingIds } },
            select: {
              id: true,
              shopifyOrderNumber: true,
              totalUsd: true,
              customerEmail: true,
              createdAt: true,
              fulfillmentStatus: true,
            },
            orderBy: { createdAt: "desc" },
            take: 20,
          }),
          prisma.order.count({ where: { listingId: { in: listingIds } } }),
          prisma.order.aggregate({
            where: { listingId: { in: listingIds } },
            _sum: { totalUsd: true },
          }),
        ])
      : [[], 0, { _sum: { totalUsd: 0 } }];

  return {
    design,
    totalOrders,
    totalRevenue: totalRevenue._sum.totalUsd || 0,
    avgOrderValue: totalOrders > 0 ? (totalRevenue._sum.totalUsd || 0) / totalOrders : 0,
    listings,
    recentOrders: orders,
  };
}
