import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import { getOrCreateAutoQueueConfig, getStoreColorToneMap } from "@/lib/auto-queue/service";
import { prisma } from "@/lib/db";

const updateConfigSchema = z.object({
  storeId: z.string().min(1),
  sheetName: z.string().min(1).max(200).optional(),
  sheetUrl: z.string().url().nullable().optional(),
  larkWikiToken: z.string().min(4).max(120).nullable().optional(),
  larkTableId: z.string().min(4).max(120).nullable().optional(),
  publishMode: z.enum(["draft_batch", "auto_active_gated"]).optional(),
  defaultTemplateId: z.string().nullable().optional(),
  blockPrintifyMockups: z.boolean().optional(),
  autoTrimWhitespace: z.boolean().optional(),
  minDpi: z.number().int().min(72).max(600).optional(),
  minMarginUsd: z.number().min(0).max(200).optional(),
  trademarkBlacklist: z.array(z.string().min(1).max(80)).max(200).optional(),
});

export async function GET(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const { searchParams } = new URL(request.url);
  const storeIdParam = searchParams.get("storeId");

  const stores = await prisma.store.findMany({
    where: { tenantId: session.tenantId, deletedAt: null },
    select: { id: true, name: true, shopifyDomain: true, defaultPriceUsd: true },
    orderBy: { name: "asc" },
  });

  if (stores.length === 0) {
    return NextResponse.json({
      stores: [],
      activeStoreId: null,
      config: null,
      items: [],
      storeColors: [],
      templates: [],
      winners: [],
    });
  }

  const activeStore = stores.find((s) => s.id === storeIdParam) ?? stores[0];
  const [config, items, { colors: storeColors }, templates, activeListings] = await Promise.all([
    getOrCreateAutoQueueConfig(session.tenantId, activeStore.id),
    prisma.autoQueueItem.findMany({
      where: { tenantId: session.tenantId, storeId: activeStore.id },
      include: {
        design: {
          select: {
            id: true,
            name: true,
            previewPath: true,
            storagePath: true,
            width: true,
            height: true,
            dpi: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    getStoreColorToneMap(activeStore.id),
    prisma.storeMockupTemplate.findMany({
      where: { storeId: activeStore.id },
      select: { id: true, name: true, isDefault: true, enabledSizes: true },
      orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
    }),
    prisma.listing.findMany({
      where: {
        tenantId: session.tenantId,
        storeId: activeStore.id,
        archivedAt: null,
        status: "ACTIVE",
      },
      select: {
        id: true,
        title: true,
        designId: true,
        templateId: true,
        priceUsd: true,
        printifyProductId: true,
        _count: { select: { orderLineItems: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
  ]);

  const designTemplatesMap = new Map<string, Set<string>>();
  for (const lst of activeListings) {
    if (!lst.designId || !lst.templateId) continue;
    const set = designTemplatesMap.get(lst.designId) ?? new Set<string>();
    set.add(lst.templateId);
    designTemplatesMap.set(lst.designId, set);
  }
  for (const q of items) {
    if (q.status === "REJECTED" || !q.templateId) continue;
    const set = designTemplatesMap.get(q.designId) ?? new Set<string>();
    set.add(q.templateId);
    designTemplatesMap.set(q.designId, set);
  }

  const defaultTplId = config.defaultTemplateId ?? templates[0]?.id ?? null;
  const winners = activeListings
    .filter((l) => l.designId && (!defaultTplId || l.templateId === defaultTplId))
    .map((l) => {
      const existing = [...(designTemplatesMap.get(l.designId!) ?? new Set<string>())];
      const availableTemplates = templates
        .filter((t) => !existing.includes(t.id))
        .map((t) => ({ id: t.id, name: t.name }));
      return {
        listingId: l.id,
        title: l.title,
        designId: l.designId!,
        templateId: l.templateId,
        printifyProductId: l.printifyProductId,
        ordersCount: l._count.orderLineItems,
        priceUsd: l.priceUsd,
        existingTemplateIds: existing,
        availableTemplates,
      };
    })
    .sort((a, b) => b.ordersCount - a.ordersCount);

  return NextResponse.json({
    stores: stores.map((s) => ({
      id: s.id,
      name: s.name,
      shopifyDomain: s.shopifyDomain,
      defaultPriceUsd: Number(s.defaultPriceUsd),
    })),
    activeStoreId: activeStore.id,
    config: {
      ...config,
      minMarginUsd: Number(config.minMarginUsd),
      lastSyncedAt: config.lastSyncedAt?.toISOString() ?? null,
    },
    items: items.map((item) => ({
      ...item,
      approvedAt: item.approvedAt?.toISOString() ?? null,
      createdAt: item.createdAt.toISOString(),
      updatedAt: item.updatedAt.toISOString(),
    })),
    storeColors,
    templates,
    winners,
  });
}

export async function PATCH(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => null);
  const parsed = updateConfigSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { storeId, ...updates } = parsed.data;
  const store = await prisma.store.findFirst({
    where: { id: storeId, tenantId: session.tenantId, deletedAt: null },
    select: { id: true },
  });
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const config = await getOrCreateAutoQueueConfig(session.tenantId, storeId);
  const updated = await prisma.autoQueueConfig.update({
    where: { id: config.id },
    data: updates,
  });

  return NextResponse.json({
    ...updated,
    minMarginUsd: Number(updated.minMarginUsd),
    lastSyncedAt: updated.lastSyncedAt?.toISOString() ?? null,
  });
}
