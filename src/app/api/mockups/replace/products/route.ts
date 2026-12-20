import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { extractDarkPairBase, getStoreColorToneMap } from "@/lib/auto-queue/service";
import {
  classifyGarmentKind,
  extractCatalogDesignBase,
  matchShopifyTitleToTemplateIds,
} from "@/lib/auto-queue/shopify-catalog";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { storageUrl } from "@/lib/mockup/custom-library";
import { readAppliesToColorIds } from "@/lib/mockup/global-library";
import {
  extractShopifyNumericId,
  loadShopifyProductsForMockupSwap,
  matchBulkProductQueries,
  normalizeColorKey,
  parseBulkNameQueries,
} from "@/lib/shopify/mockup-swap";

const BulkProductsQuerySchema = z.object({
  storeId: z.string().min(1),
  q: z.string().optional().default(""),
  bulkNames: z.union([z.string(), z.array(z.string())]).optional(),
  garment: z.string().optional().default("all"),
  designFilter: z.string().optional().default("all"),
  refresh: z.boolean().optional().default(false),
  page: z.number().int().min(1).optional().default(1),
  limit: z.number().int().min(10).max(200).optional().default(200),
});

async function handleProductsLookup(params: {
  tenantId: string;
  storeId: string;
  q: string;
  bulkNames: string[];
  garment: string;
  designFilter: string;
  refresh: boolean;
  page: number;
  limit: number;
}) {
  const { tenantId, storeId, q, bulkNames, garment, designFilter, refresh, page, limit } = params;

  if (!storeId) {
    return NextResponse.json({ error: "Vui lòng chọn store" }, { status: 400 });
  }

  const store = await prisma.store.findFirst({
    where: { id: storeId, tenantId, deletedAt: null },
    include: { credentials: true },
  });
  if (!store) {
    return NextResponse.json({ error: "Không tìm thấy store" }, { status: 404 });
  }
  if (!store.credentials?.shopifyTokenEncrypted) {
    return NextResponse.json(
      { error: "Store chưa kết nối Shopify hoặc thiếu token" },
      { status: 400 },
    );
  }

  try {
    const [shopifyProducts, templates, colorToneInfo, storeDesigns, localListings] =
      await Promise.all([
        loadShopifyProductsForMockupSwap(
          store.id,
          store.shopifyDomain,
          store.credentials.shopifyTokenEncrypted,
          refresh,
        ),
        prisma.storeMockupTemplate.findMany({
          where: { storeId: store.id },
          orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
          include: {
            mockupItems: {
              where: { archivedAt: null, mockup: { isActive: true, deletedAt: null } },
              select: {
                id: true,
                appliesToColorIds: true,
                mockup: { select: { id: true, name: true, view: true } },
              },
            },
          },
        }),
        getStoreColorToneMap(store.id, tenantId, null),
        prisma.design.findMany({
          where: {
            tenantId,
            storeId: store.id,
            status: "ACTIVE",
            deletedAt: null,
          },
          select: { id: true, name: true, previewPath: true, storagePath: true },
          orderBy: { createdAt: "desc" },
          take: 2000,
        }),
        prisma.listing.findMany({
          where: {
            tenantId,
            storeId: store.id,
            archivedAt: null,
            shopifyProductId: { not: null },
          },
          select: {
            id: true,
            shopifyProductId: true,
            templateId: true,
            designId: true,
            wizardDraftDesign: {
              select: {
                design: { select: { id: true, name: true, previewPath: true, storagePath: true } },
              },
            },
            wizardDraftDesignPair: {
              select: {
                lightDesign: {
                  select: {
                    design: { select: { id: true, name: true, previewPath: true, storagePath: true } },
                  },
                },
                darkDesign: {
                  select: {
                    design: { select: { id: true, name: true, previewPath: true, storagePath: true } },
                  },
                },
              },
            },
          },
          orderBy: { createdAt: "desc" },
          take: 2000,
        }),
      ]);

    const colorNameById = new Map(colorToneInfo.allStoreColors.map((c) => [c.id, c.name]));
    const formattedTemplates = templates.map((tpl) => {
      const coveredSet = new Set<string>();
      let hasGenericFallback = false;
      for (const item of tpl.mockupItems) {
        const ids = readAppliesToColorIds(item.appliesToColorIds);
        if (ids.length === 0) {
          hasGenericFallback = true;
        } else {
          for (const cid of ids) {
            const cname = colorNameById.get(cid);
            if (cname) coveredSet.add(normalizeColorKey(cname));
          }
        }
      }
      return {
        id: tpl.id,
        name: tpl.name,
        blueprintTitle: tpl.blueprintTitle,
        garmentKind: classifyGarmentKind(`${tpl.name} ${tpl.blueprintTitle}`),
        mockupCount: tpl.mockupItems.length,
        coveredColorKeys: [...coveredSet],
        hasGenericFallback,
      };
    });

    const templateRefs = templates.map((t) => ({ id: t.id, name: t.name }));

    type DesignRef = { id: string; name: string; previewUrl: string | null };
    const designById = new Map<string, DesignRef>();
    const designByBaseKey = new Map<
      string,
      { light: DesignRef | null; dark: DesignRef | null; neutral: DesignRef | null }
    >();

    const formattedDesigns = storeDesigns.map((d) => {
      const ref: DesignRef = {
        id: d.id,
        name: d.name,
        previewUrl: storageUrl(d.previewPath || d.storagePath),
      };
      designById.set(d.id, ref);
      const pair = extractDarkPairBase(d.name);
      const baseKey = extractCatalogDesignBase(pair.displayName || pair.base || d.name);
      if (baseKey) {
        const bucket = designByBaseKey.get(baseKey) ?? {
          light: null,
          dark: null,
          neutral: null,
        };
        if (pair.mode === "light" && !bucket.light) bucket.light = ref;
        else if (pair.mode === "dark" && !bucket.dark) bucket.dark = ref;
        else if (!bucket.neutral) bucket.neutral = ref;
        designByBaseKey.set(baseKey, bucket);
      }
      return { ...ref, mode: pair.mode };
    });

    const listingByNumericProductId = new Map<
      string,
      {
        listingId: string;
        templateId: string | null;
        lightDesign: DesignRef | null;
        darkDesign: DesignRef | null;
      }
    >();
    for (const l of localListings) {
      if (!l.shopifyProductId) continue;
      const numericId = extractShopifyNumericId(l.shopifyProductId);
      if (listingByNumericProductId.has(numericId)) continue;

      let lightDesign: DesignRef | null = null;
      let darkDesign: DesignRef | null = null;

      if (l.wizardDraftDesignPair) {
        const ld = l.wizardDraftDesignPair.lightDesign.design;
        const dd = l.wizardDraftDesignPair.darkDesign.design;
        lightDesign = {
          id: ld.id,
          name: ld.name,
          previewUrl: storageUrl(ld.previewPath || ld.storagePath),
        };
        darkDesign = {
          id: dd.id,
          name: dd.name,
          previewUrl: storageUrl(dd.previewPath || dd.storagePath),
        };
      } else if (l.wizardDraftDesign?.design) {
        const d = l.wizardDraftDesign.design;
        lightDesign = {
          id: d.id,
          name: d.name,
          previewUrl: storageUrl(d.previewPath || d.storagePath),
        };
      } else if (l.designId && designById.has(l.designId)) {
        lightDesign = designById.get(l.designId)!;
      }

      listingByNumericProductId.set(numericId, {
        listingId: l.id,
        templateId: l.templateId,
        lightDesign,
        darkDesign,
      });
    }

    const enriched = shopifyProducts.map((product) => {
      const local = listingByNumericProductId.get(product.numericId);
      const baseKey = extractCatalogDesignBase(product.title);
      const libMatch = baseKey ? designByBaseKey.get(baseKey) : undefined;

      const matchedLightDesign =
        local?.lightDesign ?? libMatch?.light ?? libMatch?.neutral ?? null;
      const matchedDarkDesign =
        local?.darkDesign ??
        (libMatch?.dark && libMatch.dark.id !== matchedLightDesign?.id ? libMatch.dark : null);

      const matchedTemplateIds = matchShopifyTitleToTemplateIds(product.title, templateRefs);
      const suggestedTemplateId =
        local?.templateId && templates.some((t) => t.id === local.templateId)
          ? local.templateId
          : (matchedTemplateIds[0] ?? templates[0]?.id ?? null);

      return {
        ...product,
        storefrontUrl: `https://${store.shopifyDomain}/products/${product.handle}`,
        localListingId: local?.listingId ?? null,
        suggestedTemplateId,
        matchedLightDesign,
        matchedDarkDesign,
      };
    });

    const garmentCounts: Record<string, number> = { all: enriched.length };
    for (const item of enriched) {
      garmentCounts[item.garmentKind] = (garmentCounts[item.garmentKind] ?? 0) + 1;
    }

    const baseFiltered = enriched.filter((item) => {
      if (garment !== "all" && item.garmentKind !== garment) return false;
      if (designFilter === "ready" && !item.matchedLightDesign && !item.matchedDarkDesign) {
        return false;
      }
      if (designFilter === "missing" && (item.matchedLightDesign || item.matchedDarkDesign)) {
        return false;
      }
      return true;
    });

    let filtered = baseFiltered;
    let unmatchedNames: string[] = [];

    if (bulkNames.length > 0) {
      const bulkResult = matchBulkProductQueries(baseFiltered, bulkNames);
      filtered = bulkResult.matched;
      unmatchedNames = bulkResult.unmatchedQueries;
    } else if (q) {
      filtered = baseFiltered.filter((item) => {
        const hay = `${item.title} ${item.handle} ${item.productType} ${item.colors.join(" ")}`.toLowerCase();
        return hay.includes(q);
      });
    }

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * limit;
    const pageItems = filtered.slice(startIdx, startIdx + limit);

    return NextResponse.json({
      store: {
        id: store.id,
        name: store.name,
        shopifyDomain: store.shopifyDomain,
      },
      products: pageItems,
      total,
      totalShopifyProducts: enriched.length,
      page: safePage,
      limit,
      totalPages,
      garmentCounts,
      unmatchedNames,
      templates: formattedTemplates,
      designs: formattedDesigns.slice(0, 500),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Không tải được sản phẩm từ Shopify" },
      { status: 502 },
    );
  }
}

export async function GET(request: NextRequest) {
  const { session, response } = await requireFeature("mockup_library");
  if (response) return response;

  const { searchParams } = request.nextUrl;
  return handleProductsLookup({
    tenantId: session.tenantId,
    storeId: searchParams.get("storeId")?.trim() || "",
    q: (searchParams.get("q") || "").trim().toLowerCase(),
    bulkNames: [],
    garment: (searchParams.get("garment") || "all").trim().toLowerCase(),
    designFilter: (searchParams.get("designFilter") || "all").trim().toLowerCase(),
    refresh: searchParams.get("refresh") === "1",
    page: Math.max(1, Number.parseInt(searchParams.get("page") || "1", 10) || 1),
    limit: Math.min(50, Math.max(10, Number.parseInt(searchParams.get("limit") || "20", 10) || 20)),
  });
}

export async function POST(request: NextRequest) {
  const { session, response } = await requireFeature("mockup_library");
  if (response) return response;

  const parsed = BulkProductsQuerySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Dữ liệu tìm kiếm hàng loạt không hợp lệ", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const data = parsed.data;
  const bulkNames = data.bulkNames ? parseBulkNameQueries(data.bulkNames) : [];

  return handleProductsLookup({
    tenantId: session.tenantId,
    storeId: data.storeId.trim(),
    q: data.q.trim().toLowerCase(),
    bulkNames,
    garment: data.garment.trim().toLowerCase(),
    designFilter: data.designFilter.trim().toLowerCase(),
    refresh: data.refresh,
    page: data.page,
    limit: bulkNames.length > 0 ? Math.min(200, Math.max(50, data.limit)) : Math.min(50, data.limit),
  });
}
