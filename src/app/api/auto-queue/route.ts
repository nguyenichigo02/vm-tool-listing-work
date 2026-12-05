import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import { getOrCreateAutoQueueConfig, getStoreColorToneMap } from "@/lib/auto-queue/service";
import { prisma } from "@/lib/db";
import { normalizeCompositeRegionPx } from "@/lib/mockup/custom-library";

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
  const [config, items, templates, activeListings] = await Promise.all([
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
        darkDesign: {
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

  const defaultTplId = config.defaultTemplateId ?? templates[0]?.id ?? null;
  const { colors: storeColors, allStoreColors } = await getStoreColorToneMap(
    activeStore.id,
    session.tenantId,
    defaultTplId,
  );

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

  // Build colorName (lowercase) -> default template shirt mockup overlay metadata for instant UI preview
  const mockupByColor: Record<
    string,
    {
      url: string;
      width: number;
      height: number;
      region: {
        x: number;
        y: number;
        width: number;
        height: number;
        imageWidth?: number;
        imageHeight?: number;
      } | null;
    }
  > = {};
  if (defaultTplId) {
    const tplMockups = await prisma.templateMockupItem.findMany({
      where: { templateId: defaultTplId, archivedAt: null },
      include: {
        mockup: {
          select: {
            storagePath: true,
            previewPath: true,
            width: true,
            height: true,
            compositeRegionPx: true,
            view: true,
          },
        },
      },
      orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }],
    });
    const colorNameById = new Map(storeColors.map((c) => [c.id, c.name.trim().toLowerCase()]));
    for (const tm of tplMockups) {
      if (tm.mockup.view && tm.mockup.view !== "front") continue;
      const imgKey = tm.mockup.previewPath || tm.mockup.storagePath;
      if (!imgKey) continue;
      const entry = {
        url: `/api/files/${imgKey}`,
        width: tm.mockup.width || 1000,
        height: tm.mockup.height || 1000,
        region: normalizeCompositeRegionPx(tm.mockup.compositeRegionPx),
      };
      if (!mockupByColor.__default__) {
        mockupByColor.__default__ = entry;
      }
      const rawColorIds = Array.isArray(tm.appliesToColorIds)
        ? (tm.appliesToColorIds as unknown[])
        : [];
      for (const cid of rawColorIds) {
        if (typeof cid !== "string") continue;
        const cName = colorNameById.get(cid);
        if (cName && !mockupByColor[cName]) {
          mockupByColor[cName] = entry;
        }
      }
    }
  }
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
    allStoreColors,
    mockupByColor,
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
