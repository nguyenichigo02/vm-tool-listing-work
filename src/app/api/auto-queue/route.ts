import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import {
  extractDarkPairBase,
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
} from "@/lib/auto-queue/service";
import {
  extractCatalogDesignBase,
  loadShopifyStoreCatalogSnapshot,
  loadShopifyStoreSales30dSnapshot,
} from "@/lib/auto-queue/shopify-catalog";
import { prisma } from "@/lib/db";
import { normalizeCompositeRegionPx } from "@/lib/mockup/custom-library";
import type { VariantQuotaView } from "@/lib/publish/shopify-variant-quota";
import {
  evaluateStoreVariantQuota,
  loadStoreVariantQuotaSnapshot,
} from "@/lib/publish/shopify-variant-quota-source";

const updateConfigSchema = z.object({
  storeId: z.string().min(1),
  sheetName: z.string().min(1).max(200).optional(),
  sheetUrl: z.string().trim().max(500).nullable().optional(),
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
  const refreshQuota = searchParams.get("refreshQuota") === "1";
  const refreshCatalog = searchParams.get("refreshCatalog") === "1";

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
      select: {
        id: true,
        name: true,
        isDefault: true,
        enabledSizes: true,
        colors: {
          where: { color: { enabled: true } },
          orderBy: { sortOrder: "asc" },
          select: { color: { select: { id: true, name: true } } },
        },
      },
      orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
    }),
    prisma.listing.findMany({
      where: {
        tenantId: session.tenantId,
        storeId: activeStore.id,
        archivedAt: null,
        OR: [{ status: "ACTIVE" }, { shopifyProductId: { not: null } }],
      },
      select: {
        id: true,
        title: true,
        designId: true,
        templateId: true,
        priceUsd: true,
        printifyProductId: true,
        shopifyProductId: true,
        createdAt: true,
        wizardDraftDesign: { select: { designId: true } },
        wizardDraftDesignPair: {
          select: {
            lightDesign: { select: { designId: true } },
            darkDesign: { select: { designId: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 2000,
    }),
  ]);

  const defaultTplId = config.defaultTemplateId ?? templates[0]?.id ?? null;
  const { colors: storeColors, allStoreColors } = await getStoreColorToneMap(
    activeStore.id,
    session.tenantId,
    defaultTplId,
  );

  const resolveListingDesignId = (l: (typeof activeListings)[number]): string | null =>
    l.designId ??
    l.wizardDraftDesign?.designId ??
    l.wizardDraftDesignPair?.lightDesign?.designId ??
    l.wizardDraftDesignPair?.darkDesign?.designId ??
    null;

  const designTemplatesMap = new Map<string, Set<string>>();
  for (const lst of activeListings) {
    const resolvedId = resolveListingDesignId(lst);
    if (!resolvedId || !lst.templateId) continue;
    const set = designTemplatesMap.get(resolvedId) ?? new Set<string>();
    set.add(lst.templateId);
    designTemplatesMap.set(resolvedId, set);
  }
  for (const q of items) {
    if (q.status === "REJECTED" || !q.templateId) continue;
    const set = designTemplatesMap.get(q.designId) ?? new Set<string>();
    set.add(q.templateId);
    designTemplatesMap.set(q.designId, set);
  }

  // Build templateId -> colorName (lowercase) -> shirt mockup overlay metadata for instant UI preview
  type MockupOverlayEntry = {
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
  };
  const mockupByTemplate: Record<string, Record<string, MockupOverlayEntry>> = {};
  const allTemplateIds = templates.map((t) => t.id);
  if (allTemplateIds.length > 0) {
    const tplMockups = await prisma.templateMockupItem.findMany({
      where: {
        templateId: { in: allTemplateIds },
        archivedAt: null,
        mockup: { isActive: true, deletedAt: null },
      },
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
    const colorNameById = new Map(allStoreColors.map((c) => [c.id, c.name.trim().toLowerCase()]));
    // Prefer "front" mockups first; fall back to other views (e.g. "back" for Racerback Tank Top)
    // when a template has no "front" mockups configured for a color.
    const orderedMockups = [
      ...tplMockups.filter((tm) => !tm.mockup.view || tm.mockup.view.toLowerCase() === "front"),
      ...tplMockups.filter((tm) => tm.mockup.view && tm.mockup.view.toLowerCase() !== "front"),
    ];
    for (const tm of orderedMockups) {
      const imgKey = tm.mockup.previewPath || tm.mockup.storagePath;
      if (!imgKey) continue;
      const entry: MockupOverlayEntry = {
        url: `/api/files/${imgKey}`,
        width: tm.mockup.width || 1000,
        height: tm.mockup.height || 1000,
        region: normalizeCompositeRegionPx(tm.mockup.compositeRegionPx),
      };
      const map = (mockupByTemplate[tm.templateId] ??= {});
      if (!map.__default__) {
        map.__default__ = entry;
      }
      const rawColorIds = Array.isArray(tm.appliesToColorIds)
        ? (tm.appliesToColorIds as unknown[])
        : [];
      for (const cid of rawColorIds) {
        if (typeof cid !== "string") continue;
        const cName = colorNameById.get(cid);
        if (cName && !map[cName]) {
          map[cName] = entry;
        }
      }
    }
  }
  const mockupByColor: Record<string, MockupOverlayEntry> =
    (defaultTplId ? mockupByTemplate[defaultTplId] : undefined) ?? {};
  // Reconcile queue items against WizardDrafts & all published Listings in this store:
  const approvedDraftIds = [
    ...new Set(
      items
        .filter((i) => i.status === "APPROVED" && i.wizardDraftId)
        .map((i) => i.wizardDraftId!),
    ),
  ];
  const allItemDesignIds = [
    ...new Set(
      items.flatMap((i) => (i.darkDesignId ? [i.designId, i.darkDesignId] : [i.designId])),
    ),
  ];
  const now = new Date();
  const [linkedDrafts, publishedStoreListings, storeQuota, shopifyCatalog, shopifySales30d] =
    await Promise.all([
    approvedDraftIds.length > 0
      ? prisma.wizardDraft.findMany({
          where: { id: { in: approvedDraftIds }, tenantId: session.tenantId },
          select: {
            id: true,
            draftDesigns: { select: { designId: true } },
          },
        })
      : Promise.resolve([]),
    allItemDesignIds.length > 0 || approvedDraftIds.length > 0
      ? prisma.listing.findMany({
          where: {
            tenantId: session.tenantId,
            storeId: activeStore.id,
            archivedAt: null,
            OR: [{ status: "ACTIVE" }, { shopifyProductId: { not: null } }],
            AND: [
              {
                OR: [
                  ...(approvedDraftIds.length > 0
                    ? [{ wizardDraftId: { in: approvedDraftIds } }]
                    : []),
                  ...(allItemDesignIds.length > 0
                    ? [
                        { designId: { in: allItemDesignIds } },
                        { wizardDraftDesign: { designId: { in: allItemDesignIds } } },
                        {
                          wizardDraftDesignPair: {
                            OR: [
                              { lightDesign: { designId: { in: allItemDesignIds } } },
                              { darkDesign: { designId: { in: allItemDesignIds } } },
                            ],
                          },
                        },
                      ]
                    : []),
                ],
              },
            ],
          },
          select: {
            id: true,
            designId: true,
            templateId: true,
            wizardDraftId: true,
            status: true,
            shopifyProductId: true,
            publishedAt: true,
            createdAt: true,
            wizardDraftDesign: { select: { designId: true } },
            wizardDraftDesignPair: {
              select: {
                lightDesign: { select: { designId: true } },
                darkDesign: { select: { designId: true } },
              },
            },
          },
          orderBy: { createdAt: "desc" },
        })
      : Promise.resolve([]),
    (async (): Promise<VariantQuotaView | null> => {
      try {
        const snapshot = await loadStoreVariantQuotaSnapshot(activeStore.id, now, {
          forceRefresh: refreshQuota,
        });
        return await evaluateStoreVariantQuota({
          db: prisma,
          storeId: activeStore.id,
          needed: 0,
          now,
          snapshot,
        });
      } catch {
        return null;
      }
    })(),
    loadShopifyStoreCatalogSnapshot(
      activeStore.id,
      templates.map((t) => ({ id: t.id, name: t.name })),
      { forceRefresh: refreshCatalog },
    ),
    loadShopifyStoreSales30dSnapshot(activeStore.id, {
      forceRefresh: refreshCatalog,
      days: 30,
    }),
  ]);

  // Preload store designs so BOTH local listings and Shopify-only products can pair light + dark versions
  const storeDesigns = await prisma.design.findMany({
    where: {
      tenantId: session.tenantId,
      storeId: activeStore.id,
      status: "ACTIVE",
      deletedAt: null,
    },
    select: { id: true, name: true },
    orderBy: { createdAt: "desc" },
    take: 2000,
  });
  const activeDesignIdSet = new Set(storeDesigns.map((d) => d.id));
  const designByBaseKey = new Map<
    string,
    { lightId: string | null; darkId: string | null; neutralId: string | null }
  >();
  for (const d of storeDesigns) {
    const pair = extractDarkPairBase(d.name);
    const baseKey = extractCatalogDesignBase(pair.displayName || pair.base || d.name);
    if (!baseKey) continue;
    const entry = designByBaseKey.get(baseKey) ?? {
      lightId: null,
      darkId: null,
      neutralId: null,
    };
    if (pair.mode === "light" && !entry.lightId) entry.lightId = d.id;
    else if (pair.mode === "dark" && !entry.darkId) entry.darkId = d.id;
    else if (!entry.neutralId) entry.neutralId = d.id;
    designByBaseKey.set(baseKey, entry);
  }

  const seenWinnerKeys = new Set<string>();
  const coveredBaseKeys = new Set<string>();
  const dbWinners = activeListings
    .map((l) => ({ listing: l, resolvedDesignId: resolveListingDesignId(l) }))
    .filter(({ listing: l, resolvedDesignId }) => {
      if (!resolvedDesignId) return false;
      const baseKey = extractCatalogDesignBase(l.title);
      const dedupeKey = baseKey || resolvedDesignId;
      if (seenWinnerKeys.has(dedupeKey)) return false;
      seenWinnerKeys.add(dedupeKey);
      if (baseKey) coveredBaseKeys.add(baseKey);
      return true;
    })
    .map(({ listing: l, resolvedDesignId }) => {
      const dbSet = designTemplatesMap.get(resolvedDesignId!) ?? new Set<string>();
      const baseKey = extractCatalogDesignBase(l.title);
      const shopifySet =
        shopifyCatalog.ok && baseKey
          ? (shopifyCatalog.templatesByDesignBase.get(baseKey) ?? new Set<string>())
          : new Set<string>();
      const combinedExisting = new Set<string>([...dbSet, ...shopifySet]);
      const existingTemplates = templates
        .filter((t) => combinedExisting.has(t.id))
        .map((t) => ({
          id: t.id,
          name: t.name,
          onShopify: shopifySet.has(t.id),
        }));
      const availableTemplates = templates
        .filter((t) => !combinedExisting.has(t.id))
        .map((t) => ({ id: t.id, name: t.name }));
      const sales30d =
        shopifySales30d.ok && baseKey ? shopifySales30d.salesByDesignBase.get(baseKey) : undefined;
      const matchedLibrary = baseKey ? designByBaseKey.get(baseKey) : undefined;
      // Only treat the listing's linked design IDs as usable if they are still ACTIVE (not deleted)
      const liveListingPrimaryId =
        resolvedDesignId && activeDesignIdSet.has(resolvedDesignId) ? resolvedDesignId : null;
      const rawListingDarkId = l.wizardDraftDesignPair?.darkDesign?.designId ?? null;
      const liveListingDarkId =
        rawListingDarkId && activeDesignIdSet.has(rawListingDarkId) ? rawListingDarkId : null;

      const lightOrNeutralId =
        liveListingPrimaryId ?? matchedLibrary?.lightId ?? matchedLibrary?.neutralId ?? null;
      const darkCandidateId = liveListingDarkId ?? matchedLibrary?.darkId ?? null;
      const finalPrimaryId = lightOrNeutralId ?? darkCandidateId ?? "";
      const finalDarkId =
        lightOrNeutralId && darkCandidateId && darkCandidateId !== lightOrNeutralId
          ? darkCandidateId
          : null;
      const designPairStatus = (!finalPrimaryId
        ? "none"
        : finalDarkId
          ? "both"
          : !lightOrNeutralId && darkCandidateId
            ? "dark_only"
            : "light_only") as "both" | "light_only" | "dark_only" | "none";
      return {
        listingId: l.id,
        title: l.title,
        designId: finalPrimaryId,
        darkDesignId: finalDarkId,
        designPairStatus,
        templateId: l.templateId,
        printifyProductId: l.printifyProductId,
        shopifyProductId: l.shopifyProductId,
        priceUsd: l.priceUsd,
        createdAt: l.createdAt.toISOString(),
        existingTemplateIds: [...combinedExisting],
        existingTemplates,
        availableTemplates,
        totalTemplatesCount: templates.length,
        shopifyVerified: shopifyCatalog.ok,
        canClone: Boolean(finalPrimaryId),
        sales30dUnits: sales30d?.unitsSold ?? 0,
        sales30dOrders: sales30d?.ordersCount ?? 0,
      };
    });

  // Also include products found live on Shopify that don't have a local Listing row yet,
  // matching against the store's Design library so they can be cloned directly when artwork exists.
  const shopifyOnlyWinners: typeof dbWinners = [];
  if (shopifyCatalog.ok) {
    for (const summary of shopifyCatalog.designsByBase.values()) {
      if (coveredBaseKeys.has(summary.baseKey)) continue;
      if (summary.templateIds.size === 0) continue;
      const existingTemplates = templates
        .filter((t) => summary.templateIds.has(t.id))
        .map((t) => ({ id: t.id, name: t.name, onShopify: true }));
      const availableTemplates = templates
        .filter((t) => !summary.templateIds.has(t.id))
        .map((t) => ({ id: t.id, name: t.name }));
      const matchedDesign = designByBaseKey.get(summary.baseKey);
      const lightOrNeutralId = matchedDesign?.lightId ?? matchedDesign?.neutralId ?? null;
      const primaryDesignId = lightOrNeutralId ?? matchedDesign?.darkId ?? "";
      const pairedDarkId =
        lightOrNeutralId && matchedDesign?.darkId && matchedDesign.darkId !== lightOrNeutralId
          ? matchedDesign.darkId
          : null;
      const designPairStatus: "both" | "light_only" | "dark_only" | "none" = !primaryDesignId
        ? "none"
        : pairedDarkId
          ? "both"
          : !lightOrNeutralId && matchedDesign?.darkId
            ? "dark_only"
            : "light_only";
      const sales30d = shopifySales30d.ok
        ? shopifySales30d.salesByDesignBase.get(summary.baseKey)
        : undefined;
      shopifyOnlyWinners.push({
        listingId: `shopify:${summary.shopifyProductId}`,
        title: summary.title,
        designId: primaryDesignId,
        darkDesignId: pairedDarkId,
        designPairStatus,
        templateId: existingTemplates[0]?.id ?? null,
        printifyProductId: null,
        shopifyProductId: summary.shopifyProductId,
        priceUsd: Number(activeStore.defaultPriceUsd) || 32.99,
        createdAt: shopifyCatalog.checkedAt,
        existingTemplateIds: [...summary.templateIds],
        existingTemplates,
        availableTemplates,
        totalTemplatesCount: templates.length,
        shopifyVerified: true,
        canClone: Boolean(primaryDesignId),
        sales30dUnits: sales30d?.unitsSold ?? 0,
        sales30dOrders: sales30d?.ordersCount ?? 0,
      });
    }
  }

  const winners = [...dbWinners, ...shopifyOnlyWinners].sort((a, b) => {
    if (b.sales30dUnits !== a.sales30dUnits) return b.sales30dUnits - a.sales30dUnits;
    return b.sales30dOrders - a.sales30dOrders;
  });

  const draftById = new Map(linkedDrafts.map((d) => [d.id, d]));
  const publishedListingsMeta = publishedStoreListings.map((l) => {
    const designIds = new Set<string>();
    if (l.designId) designIds.add(l.designId);
    if (l.wizardDraftDesign?.designId) designIds.add(l.wizardDraftDesign.designId);
    if (l.wizardDraftDesignPair?.lightDesign?.designId) {
      designIds.add(l.wizardDraftDesignPair.lightDesign.designId);
    }
    if (l.wizardDraftDesignPair?.darkDesign?.designId) {
      designIds.add(l.wizardDraftDesignPair.darkDesign.designId);
    }
    return {
      id: l.id,
      templateId: l.templateId,
      wizardDraftId: l.wizardDraftId,
      publishedAt: (l.publishedAt ?? l.createdAt).toISOString(),
      designIds,
    };
  });
  const revertedUpdates: Array<Promise<unknown>> = [];

  const enrichedItems = items.map((item) => {
    let status = item.status;
    let wizardDraftId = item.wizardDraftId;
    let approvedAt = item.approvedAt;
    let gates = item.gates;
    let publishState: "NONE" | "IN_WIZARD" | "PUBLISHED" = "NONE";
    let publishedListingId: string | null = null;
    let publishedAt: string | null = null;

    const itemDesignIds = item.darkDesignId
      ? [item.designId, item.darkDesignId]
      : [item.designId];
    const matchedPublishedListing =
      item.status !== "REJECTED"
        ? publishedListingsMeta.find((l) => {
            const sharesDesign = itemDesignIds.some((id) => l.designIds.has(id));
            if (!sharesDesign) return false;
            if (item.wizardDraftId && l.wizardDraftId === item.wizardDraftId) return true;
            if (item.templateId && l.templateId && item.templateId !== l.templateId) {
              return false;
            }
            return true;
          })
        : undefined;

    if (matchedPublishedListing) {
      publishState = "PUBLISHED";
      publishedListingId = matchedPublishedListing.id;
      publishedAt = matchedPublishedListing.publishedAt;
    } else if (item.status === "APPROVED" && item.wizardDraftId) {
      const draft = draftById.get(item.wizardDraftId);
      const stillInDraft = Boolean(
        draft && draft.draftDesigns.some((dd) => itemDesignIds.includes(dd.designId)),
      );
      if (!stillInDraft) {
        const reason = draft
          ? "Chưa được list — đã gỡ khỏi Wizard Draft (ví dụ để giảm quota). Bấm Approve để list lại."
          : "Chưa được list — bản nháp Wizard đã bị xóa. Bấm Approve để list lại.";
        const nextGates = {
          ...((item.gates && typeof item.gates === "object" ? item.gates : {}) as Record<
            string,
            unknown
          >),
          returnedReason: reason,
        };
        status = "READY_DRAFT";
        wizardDraftId = null;
        approvedAt = null;
        gates = nextGates as unknown as typeof item.gates;
        publishState = "NONE";
        revertedUpdates.push(
          prisma.autoQueueItem.update({
            where: { id: item.id },
            data: {
              status: "READY_DRAFT",
              wizardDraftId: null,
              approvedAt: null,
              gates: nextGates as unknown as object,
            },
          }),
        );
      } else {
        publishState = "IN_WIZARD";
      }
    }

    return {
      ...item,
      status,
      wizardDraftId,
      gates,
      publishState,
      publishedListingId,
      publishedAt,
      approvedAt: approvedAt?.toISOString() ?? null,
      createdAt: item.createdAt.toISOString(),
      updatedAt: item.updatedAt.toISOString(),
    };
  });

  if (revertedUpdates.length > 0) {
    await Promise.allSettled(revertedUpdates);
  }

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
    items: enrichedItems,
    storeColors,
    allStoreColors,
    mockupByColor,
    mockupByTemplate,
    templates: (() => {
      const colorById = new Map(allStoreColors.map((c) => [c.id, c]));
      return templates.map((t) => {
        const mappedColors = t.colors
          .map((tc) => colorById.get(tc.color.id))
          .filter((c): c is (typeof allStoreColors)[number] => Boolean(c));
        return {
          id: t.id,
          name: t.name,
          isDefault: t.isDefault,
          enabledSizes: t.enabledSizes,
          colors: mappedColors.length > 0 ? mappedColors : allStoreColors,
        };
      });
    })(),
    winners,
    storeQuota,
    shopifyCatalogMeta: {
      ok: shopifyCatalog.ok,
      totalProductsChecked: shopifyCatalog.totalProductsChecked,
      checkedAt: shopifyCatalog.checkedAt,
      error: shopifyCatalog.error ?? null,
    },
    sales30dMeta: {
      ok: shopifySales30d.ok,
      source: shopifySales30d.source,
      days: shopifySales30d.days,
      totalOrdersChecked: shopifySales30d.totalOrdersChecked,
      checkedAt: shopifySales30d.checkedAt,
      error: shopifySales30d.error ?? null,
    },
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
