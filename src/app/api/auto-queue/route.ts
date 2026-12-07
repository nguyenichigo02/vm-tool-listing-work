import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import { getOrCreateAutoQueueConfig, getStoreColorToneMap } from "@/lib/auto-queue/service";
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
      where: {
        templateId: defaultTplId,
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

  // Reconcile queue items against WizardDrafts & all published Listings in this store:
  // 1) Any item (including previously published ones) with an ACTIVE / shopify-linked Listing
  //    for the same draft OR same (designId/darkDesignId + templateId) -> publishState = "PUBLISHED"
  //    (moves automatically to "Đã list xong" tab)
  // 2) APPROVED item removed from its WizardDraft (e.g., to fit store quota) or draft deleted
  //    without being published -> auto-revert to READY_DRAFT with returnedReason.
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
  const [linkedDrafts, publishedStoreListings, storeQuota] = await Promise.all([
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
        const snapshot = await loadStoreVariantQuotaSnapshot(activeStore.id, now);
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
  ]);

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
    templates,
    winners,
    storeQuota,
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
