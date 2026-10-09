import type { Prisma } from "@prisma/client";
import { lockDesignAssetRetention, lockWizardAssetRetention } from "@/lib/assets/retention-lock";
import { isMockupFallbackForcedForDev } from "@/lib/config/runtime-controls";
import { prisma } from "@/lib/db";
import type { EffectiveColorGroup } from "@/lib/designs/color-classifier";
import { loadColorGroupOverrideMap } from "@/lib/designs/color-group-overrides";
import { applyEffectivePrintifyColorHexes } from "@/lib/designs/effective-color-hex";
import { normalizeCompositeRegionPx } from "@/lib/mockup/custom-library";
import {
  assertColorFilterHasColors,
  type PairColorFilterResult,
  resolveColorFilterForDraftDesign,
} from "@/lib/mockup/pair-color-filter";
import { resolveEffectivePlacementData } from "@/lib/mockup/plan";
import { buildCustomMockupImageRows } from "@/lib/mockup/printify-poll-worker";
import { getMockupCompositeQueue, getPrintifyMockupQueue } from "@/lib/mockup/queue";
import { buildListingReadyPlacementData } from "@/lib/placement/auto-place";
import { DEFAULT_PLACEMENT, DEFAULT_PRINT_AREA } from "@/lib/placement/types";
import { getClientForStore } from "@/lib/printify/account";
import {
  buildVariantColorLookup,
  variantMatchesColor,
} from "@/lib/printify/catalog-variant-lookup";
import { buildPrintifyPlacementData } from "@/lib/printify/placement-profile";
import { createOrUpdatePrintifyProduct, ensurePrintifyImage } from "@/lib/printify/product";
import {
  computeEnabledVariantSelection,
  readVariantCatalogForSelection,
} from "@/lib/printify/variant-catalog";
import { sseChannels } from "@/lib/sse/channel";
import { formatTemplateMissing, getTemplateReadiness } from "@/lib/stores/template-readiness";
import { getPublishUnitForDraftDesign, getWizardPublishUnits } from "@/lib/wizard/publish-units";

const DEFAULT_PLACEMENT_DATA = {
  version: "2.1",
  variants: { _default: { front: DEFAULT_PLACEMENT } },
} as const;

export class MockupGenerationError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
    public readonly code?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type MockupGenerationContext = Awaited<ReturnType<typeof loadMockupGenerationContext>>;

export type BatchMockupJobResult = {
  jobId: string;
  draftDesignId: string | null;
  designId: string;
  designName: string;
  status: string;
  totalImages?: number;
  completedImages?: number;
  failedImages?: number;
  images?: unknown[];
};

export type BatchMockupJobFailure = {
  draftDesignId: string | null;
  designId: string;
  designName: string;
  error: string;
};

/**
 * Create a MockupJob only while the owning design is still RETAINED. Takes the same
 * advisory lock as the retention claim transaction so a job can never be enqueued on a
 * design that just entered purge between context load and job creation.
 */
async function createMockupJobRetainingDesignAssets(
  designId: string,
  data: Prisma.MockupJobUncheckedCreateInput,
) {
  return prisma.$transaction(async (tx) => {
    await lockWizardAssetRetention(tx, data.draftId);
    const wizard = await tx.wizardDraft.findUnique({
      where: { id: data.draftId },
      select: { assetRetentionState: true },
    });
    if (!wizard || wizard.assetRetentionState !== "RETAINED")
      throw new MockupGenerationError("Wizard đã được dọn asset.", 409, "WIZARD_ASSETS_PURGED");
    await lockDesignAssetRetention(tx, [designId]);
    const retained = await tx.design.count({
      where: { id: designId, assetRetentionState: "RETAINED" },
    });
    if (retained !== 1) {
      throw new MockupGenerationError(
        "Design này đã được dọn asset sau khi listing thành công nên không thể tạo mockup lại.",
        409,
        "DESIGN_ASSETS_PURGED",
      );
    }
    return tx.mockupJob.create({ data });
  });
}

export type PreparedMockupGeneration = {
  template: NonNullable<MockupGenerationContext["draft"]["template"]>;
  enabledVariantIds: number[];
  placementSnapshot: Prisma.InputJsonValue;
  effectivePlacementData: NonNullable<ReturnType<typeof resolveEffectivePlacementData>>;
  client: Awaited<ReturnType<typeof getClientForStore>>["client"];
  externalShopId: number;
  /** True when template.defaultMockupSource === "CUSTOM" — skips Printify upload/product/poll */
  isCustom: boolean;
  /** Cached variant-to-color lookup — avoids duplicate Printify API calls */
  variantColorLookup: Map<number, { colorName: string }>;
  /** Store colors with Printify cache hex applied, matching wizard UI grouping */
  effectiveStoreColors: NonNullable<MockupGenerationContext["draft"]["store"]>["colors"];
  /** Tenant-global manual color group rules keyed by normalized color name */
  globalColorGroupOverrides: Map<string, EffectiveColorGroup>;
};

export async function loadMockupGenerationContext(draftId: string, tenantId: string) {
  const draft = await prisma.wizardDraft.findFirst({
    where: { id: draftId, tenantId },
    include: {
      design: true,
      draftDesigns: {
        orderBy: { sortOrder: "asc" },
        where: {
          design: {
            status: "ACTIVE",
            deletedAt: null,
          },
        },
        include: { design: true },
      },
      designPairs: {
        orderBy: { sortOrder: "asc" },
        select: {
          id: true,
          baseName: true,
          lightDraftDesignId: true,
          darkDraftDesignId: true,
          enabledColorIds: true,
        },
      },
      template: {
        include: {
          colors: {
            include: { color: true },
          },
          mockupItems: {
            where: { archivedAt: null },
            include: { mockup: true },
          },
        },
      },
      store: {
        include: {
          colors: true,
        },
      },
      mockupLibraryPicks: {
        select: {
          templateMockupItemId: true,
          isPrimary: true,
          sortOrder: true,
          compositeRegionPx: true,
          colorId: true,
        },
      },
      draftMockupItems: {
        select: {
          id: true,
          mockupId: true,
          colorId: true,
          isPrimary: true,
          sortOrder: true,
          compositeRegionPx: true,
          mockup: true,
        },
      },
    },
  });

  if (!draft) throw new MockupGenerationError("Draft not found", 404);
  if (draft.assetRetentionState !== "RETAINED")
    throw new MockupGenerationError("Wizard đã được dọn asset.", 409, "WIZARD_ASSETS_PURGED");
  const draftDesignAssets = [
    ...(draft.design ? [draft.design] : []),
    ...draft.draftDesigns.map((draftDesign) => draftDesign.design),
  ];
  if (draftDesignAssets.some((design) => design.assetRetentionState !== "RETAINED")) {
    throw new MockupGenerationError(
      "Design này đã được dọn asset sau khi listing thành công nên không thể tạo mockup lại.",
      409,
      "DESIGN_ASSETS_PURGED",
    );
  }
  return { draft, tenantId };
}

export function resolvePrimaryDraftDesign(context: MockupGenerationContext) {
  const child = context.draft.draftDesigns[0];
  if (child) return child;
  if (!context.draft.design) {
    throw new MockupGenerationError("No design attached to draft", 400);
  }
  return {
    id: null,
    designId: context.draft.design.id,
    design: context.draft.design,
    printifyImageId: context.draft.printifyImageId,
    printifyDraftProductId: context.draft.printifyDraftProductId,
  };
}

export async function prepareMockupGeneration(
  context: MockupGenerationContext,
): Promise<PreparedMockupGeneration> {
  const { draft } = context;
  let template = draft.template;
  if (!template && draft.storeId) {
    template = await prisma.storeMockupTemplate.findFirst({
      where: { storeId: draft.storeId, isDefault: true },
      include: {
        colors: {
          include: { color: true },
        },
        mockupItems: {
          where: { archivedAt: null },
          include: { mockup: true },
        },
      },
    });
  }

  if (!template) {
    throw new MockupGenerationError(
      "Store chưa có Blueprint. Vào Store Settings để cấu hình.",
      400,
    );
  }

  const readiness = getTemplateReadiness(template);
  if (!readiness.ready) {
    throw new MockupGenerationError(
      `Template chưa sẵn sàng. Còn thiếu: ${formatTemplateMissing(readiness.missing)}.`,
      400,
      "TEMPLATE_NOT_READY",
      { missing: readiness.missing },
    );
  }

  const templateVariantIds = template.enabledVariantIds ?? [];
  let enabledVariantIds: number[] =
    draft.enabledVariantIdsOverride && draft.enabledVariantIdsOverride.length > 0
      ? draft.enabledVariantIdsOverride
      : templateVariantIds;

  if (enabledVariantIds.length === 0) {
    throw new MockupGenerationError("No enabled variants", 400);
  }

  if (!draft.enabledColorIds || draft.enabledColorIds.length === 0) {
    throw new MockupGenerationError("No colors selected", 400);
  }
  if (!draft.storeId) {
    throw new MockupGenerationError("Draft has no store selected", 400);
  }

  const isCustom = (template.defaultMockupSource ?? "PRINTIFY") === "CUSTOM";

  if (isCustom) {
    await validateCustomMockupCoverage(draft, template);
  }

  const placementData = resolveEffectivePlacementData(
    draft.placementOverride,
    template.defaultPlacement,
  );
  // Fallback chain: draft override → template default → listing-ready ratio
  // default (artwork only, not the print area) → legacy fixed default.
  const primaryDesign = draft.draftDesigns[0]?.design ?? draft.design ?? null;
  const ratioDefault = primaryDesign
    ? buildListingReadyPlacementData({
        design: { widthPx: primaryDesign.width, heightPx: primaryDesign.height },
        printArea: DEFAULT_PRINT_AREA,
        template: {
          blueprintTitle: template.blueprintTitle,
          blueprintBrand: template.blueprintBrand,
        },
      })
    : null;
  const effectivePlacementData = placementData ?? ratioDefault ?? DEFAULT_PLACEMENT_DATA;
  const placementSnapshot = JSON.parse(
    JSON.stringify(effectivePlacementData),
  ) as Prisma.InputJsonValue;

  if (!isCustom && isMockupFallbackForcedForDev()) {
    throw new MockupGenerationError(
      "MOCKUP_FALLBACK_FORCE đang bật trong môi trường dev. Tắt env này để tạo Mockup chính thức bằng ảnh thật Printify.",
      409,
      "MOCKUP_FALLBACK_FORCE_ENABLED",
    );
  }

  const { client, externalShopId, printifyShopId, merchantAccountId } = await getClientForStore(
    draft.storeId,
  );
  let variantColorLookup = await buildVariantColorLookup({
    draftId: draft.id,
    preferredAccountId: merchantAccountId,
  });

  // Template presets only contain TemplateColor variant ids. When Step 3 adds
  // a catalog color, derive the effective matrix from the selected colors and
  // per-color sizes so Printify receives that color's real variant ids too.
  const templateColorIds = new Set(template.colors.map((entry) => entry.colorId));
  const hasAddedCatalogColor = draft.enabledColorIds.some(
    (colorId) => !templateColorIds.has(colorId),
  );
  if (hasAddedCatalogColor) {
    const dynamicSelection = await resolveAddedCatalogVariantSelection({
      draft,
      template,
      tenantId: context.tenantId,
      printifyShopId,
      merchantAccountId,
    });
    enabledVariantIds = dynamicSelection.enabledVariantIds;
    variantColorLookup = dynamicSelection.variantColorLookup;
  }
  const printifyColorHexes = await prisma.printifyVariantCache.findMany({
    where: {
      blueprintId: template.printifyBlueprintId,
      printProviderId: template.printifyPrintProviderId,
    },
    distinct: ["colorName"],
    select: { colorName: true, colorHex: true },
  });
  const effectiveStoreColors = applyEffectivePrintifyColorHexes(
    draft.store?.colors ?? [],
    printifyColorHexes,
  );
  const globalColorGroupOverrides = await loadColorGroupOverrideMap(context.tenantId);
  const publishUnits = getWizardPublishUnits(
    draft.draftDesigns,
    draft.designPairs,
    draft.enabledColorIds,
  );
  const emptyUnit = publishUnits.find((unit) => unit.enabledColorIds.length === 0);
  if (emptyUnit) {
    throw new MockupGenerationError(
      `${emptyUnit.label} chưa chọn màu.`,
      400,
      "PUBLISH_UNIT_HAS_NO_COLORS",
      { unitType: emptyUnit.type, unitId: emptyUnit.id },
    );
  }
  for (const pair of draft.designPairs) {
    for (const draftDesignId of [pair.lightDraftDesignId, pair.darkDraftDesignId]) {
      const filter = resolveColorFilterForDraftDesign({
        draftDesignId,
        selectedColorIds: pair.enabledColorIds,
        storeColors: effectiveStoreColors,
        pairs: draft.designPairs,
        globalColorGroupOverrides,
      });
      try {
        assertColorFilterHasColors(filter);
      } catch {
        throw new MockupGenerationError(
          `${pair.baseName} cần ít nhất một màu sáng và một màu tối.`,
          400,
          "PAIR_COLOR_GROUP_MISSING",
          { pairId: pair.id },
        );
      }
    }
  }

  // For Printify path only: validate that selected colors exist in Printify catalog
  if (!isCustom) {
    const availableColorNames = new Set(
      Array.from(variantColorLookup.values()).map((value) => value.colorName.trim().toLowerCase()),
    );
    const selectedColorNames =
      draft.store?.colors
        .filter((color) => draft.enabledColorIds.includes(color.id))
        .map((color) => color.name) ?? [];
    const missingColorNames = selectedColorNames.filter(
      (colorName) => !availableColorNames.has(colorName.trim().toLowerCase()),
    );

    if (missingColorNames.length > 0) {
      throw new MockupGenerationError(
        `Printify catalog không có enabled variant cho màu đã chọn: ${missingColorNames.join(", ")}`,
        400,
        "SELECTED_COLOR_HAS_NO_PRINTIFY_VARIANT",
      );
    }
  }

  return {
    template,
    enabledVariantIds,
    placementSnapshot,
    effectivePlacementData,
    client,
    externalShopId,
    isCustom,
    variantColorLookup,
    effectiveStoreColors,
    globalColorGroupOverrides,
  };
}

function readEnabledSizesByColor(value: unknown): Record<string, string[]> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result: Record<string, string[]> = {};
  for (const [colorName, sizes] of Object.entries(value)) {
    if (Array.isArray(sizes)) {
      result[colorName] = sizes.filter((size): size is string => typeof size === "string");
    }
  }
  return result;
}

async function resolveAddedCatalogVariantSelection(input: {
  draft: MockupGenerationContext["draft"];
  template: NonNullable<MockupGenerationContext["draft"]["template"]>;
  tenantId: string;
  printifyShopId: string;
  merchantAccountId: string;
}): Promise<{
  enabledVariantIds: number[];
  variantColorLookup: Map<number, { colorName: string }>;
}> {
  const selectedColors = (input.draft.store?.colors ?? []).filter((color) =>
    input.draft.enabledColorIds.includes(color.id),
  );
  const selectionVariants = await readVariantCatalogForSelection(
    {
      printifyShopId: input.printifyShopId,
      tenantId: input.tenantId,
      blueprintId: input.template.printifyBlueprintId,
      printProviderId: input.template.printifyPrintProviderId,
      preferredAccountId: input.merchantAccountId,
    },
    undefined,
    {
      allowStaleCommercialRows: true,
      assumeAvailableWhenCommercialCacheStale: true,
    },
  );
  const selection = computeEnabledVariantSelection(
    selectionVariants,
    selectedColors.map((color) => color.name),
    readEnabledSizesByColor(input.draft.enabledSizesByColor),
    input.draft.enabledSizes ?? [],
  );
  if (selection.effectiveVariantIds.length === 0) {
    throw new MockupGenerationError(
      "Không tìm thấy variant khả dụng cho màu/size đã chọn trong catalog Printify.",
      400,
      "SELECTED_COLOR_HAS_NO_PRINTIFY_VARIANT",
    );
  }

  const selectedVariantIds = new Set(selection.effectiveVariantIds);
  const variantColorLookup = new Map<number, { colorName: string }>();
  for (const variant of selectionVariants) {
    if (!selectedVariantIds.has(variant.variantId)) continue;
    const color = selectedColors.find((candidate) =>
      variantMatchesColor(
        {
          title: `${variant.colorName} / ${variant.size}`,
          options: { color: variant.colorName, size: variant.size },
        },
        { name: candidate.name, printifyColorId: candidate.printifyColorId },
      ),
    );
    if (color) variantColorLookup.set(variant.variantId, { colorName: color.name });
  }

  return {
    enabledVariantIds: selection.effectiveVariantIds,
    variantColorLookup,
  };
}

/**
 * Printify path: upload design, create Printify product, enqueue poll worker.
 * Used when template.defaultMockupSource === "PRINTIFY" (or unset).
 */
export async function createMockupJobForDraftDesign(
  context: MockupGenerationContext,
  prepared: PreparedMockupGeneration,
  draftDesign: ReturnType<typeof resolvePrimaryDraftDesign>,
  generationKey?: string,
): Promise<BatchMockupJobResult> {
  const { draft } = context;
  if (!draft.storeId) throw new MockupGenerationError("Draft has no store selected", 400);
  const colorFilter = getColorFilterForDraftDesign(
    context,
    draftDesign.id,
    prepared.effectiveStoreColors,
    prepared.globalColorGroupOverrides,
  );
  const variantIds = resolveVariantIdsForColorFilter({
    enabledVariantIds: prepared.enabledVariantIds,
    variantColorLookup: prepared.variantColorLookup,
    storeColors: prepared.effectiveStoreColors,
    colorFilter,
  });

  const imageId = await ensurePrintifyImage({
    client: prepared.client,
    designStoragePath: draftDesign.design.storagePath,
    cachedImageId: draftDesign.printifyImageId,
  });

  const printifyPlacementData =
    buildPrintifyPlacementData({
      printArea: DEFAULT_PRINT_AREA,
      product: {
        blueprintTitle: prepared.template.blueprintTitle,
        blueprintBrand: prepared.template.blueprintBrand,
      },
      basePlacementData: prepared.effectivePlacementData,
    }) ?? prepared.effectivePlacementData;

  const product = await createOrUpdatePrintifyProduct({
    client: prepared.client,
    shopId: prepared.externalShopId,
    productId: draftDesign.printifyDraftProductId,
    blueprintId: prepared.template.printifyBlueprintId,
    printProviderId: prepared.template.printifyPrintProviderId,
    variantIds,
    imageId,
    placementData: printifyPlacementData,
    title: `[DRAFT] ${draftDesign.design.originalFilename ?? draftDesign.design.id}`,
    description: "MockupAI draft product for preview generation",
    tags: ["mockupai", "draft-preview"],
  });

  if (draftDesign.id) {
    await prisma.wizardDraftDesign.update({
      where: { id: draftDesign.id },
      data: {
        printifyImageId: imageId,
        printifyDraftProductId: product.productId,
        lastError: null,
      },
    });
  } else {
    await prisma.wizardDraft.update({
      where: { id: draft.id },
      data: {
        printifyImageId: imageId,
        printifyDraftProductId: product.productId,
      },
    });
  }

  const mockupJob = await createMockupJobRetainingDesignAssets(draftDesign.designId, {
    generationKey,
    draftId: draft.id,
    draftDesignId: draftDesign.id,
    designId: draftDesign.designId,
    status: "running",
    totalImages: 0,
    placementSnapshot: prepared.placementSnapshot,
    colorFilterIds: colorFilter.colorIds as Prisma.InputJsonValue,
    colorGroup: colorFilter.colorGroup,
  });

  await getPrintifyMockupQueue().add("poll-printify-mockups", {
    mockupJobId: mockupJob.id,
    draftId: draft.id,
    draftDesignId: draftDesign.id,
    designId: draftDesign.designId,
    storeId: draft.storeId,
    productId: product.productId,
    colorFilterIds: colorFilter.colorIds,
    colorGroup: colorFilter.colorGroup,
  });

  return {
    jobId: mockupJob.id,
    draftDesignId: draftDesign.id,
    designId: draftDesign.designId,
    designName: draftDesign.design.name,
    status: "running",
    totalImages: 0,
    completedImages: 0,
    failedImages: 0,
  };
}

/**
 * Custom path: skip Printify entirely. Resolve custom mockup sources directly,
 * create MockupImage rows, enqueue COMPOSITE renders if needed.
 * Used when template.defaultMockupSource === "CUSTOM".
 *
 * Saves 30–90s and 5+ Printify API calls per design.
 */
export async function createCustomMockupJobForDraftDesign(
  context: MockupGenerationContext,
  prepared: PreparedMockupGeneration,
  draftDesign: ReturnType<typeof resolvePrimaryDraftDesign>,
  generationKey?: string,
): Promise<BatchMockupJobResult> {
  const { draft } = context;
  const colorFilter = getColorFilterForDraftDesign(
    context,
    draftDesign.id,
    prepared.effectiveStoreColors,
    prepared.globalColorGroupOverrides,
  );

  // Reuse variant-color lookup from prepare step (avoids duplicate Printify API call)
  const variantColorLookup = prepared.variantColorLookup;

  // Resolve custom sources for selected colors
  const enabledColorSet = new Set(colorFilter.colorIds);
  const storeColors = prepared.effectiveStoreColors;
  const colorsById = new Map(
    storeColors.filter((c) => enabledColorSet.has(c.id)).map((c) => [c.id, { name: c.name }]),
  );
  const colorIds = [...colorsById.keys()];

  // Fetch both reusable template picks and listing-only mockups. The latter
  // never need a TemplateMockupItem; their draft item id becomes the source id
  // in the custom mockup URL.
  const [templatePicks, draftMockupItems] = await Promise.all([
    prisma.wizardDraftMockupLibraryPick.findMany({
      where: {
        draftId: draft.id,
        colorId: { in: colorIds },
      },
      orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      include: {
        color: true,
        templateMockupItem: {
          include: { mockup: true },
        },
      },
    }),
    prisma.wizardDraftMockupItem.findMany({
      where: {
        draftId: draft.id,
        colorId: { in: colorIds },
      },
      orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      include: { color: true, mockup: true },
    }),
  ]);

  // Build source-like entries from both pick types for the custom row builder.
  const pickSources = [
    ...templatePicks.map((pick) => ({
      id: pick.id,
      colorId: pick.colorId,
      label: pick.templateMockupItem.mockup.name,
      view: pick.templateMockupItem.mockup.view,
      sceneType: pick.templateMockupItem.mockup.sceneType,
      renderMode: pick.templateMockupItem.mockup.renderMode as "COMPOSITE",
      outputPath: null,
      isPrimary: pick.isPrimary,
      sortOrder: pick.sortOrder,
      templateMockupItemId: pick.templateMockupItemId,
      isDraftOnly: false,
    })),
    ...draftMockupItems.map((item) => ({
      id: item.id,
      colorId: item.colorId,
      label: item.mockup.name,
      view: item.mockup.view,
      sceneType: item.mockup.sceneType,
      renderMode: item.mockup.renderMode as "COMPOSITE",
      outputPath: null,
      isPrimary: item.isPrimary,
      sortOrder: item.sortOrder,
      templateMockupItemId: undefined,
      isDraftOnly: true,
    })),
  ].sort((a, b) => {
    if (a.colorId === b.colorId && a.isDraftOnly !== b.isDraftOnly) {
      return a.isDraftOnly ? -1 : 1;
    }
    return a.sortOrder - b.sortOrder;
  });

  const draftRows = buildCustomMockupImageRows({
    sources: pickSources.map((s) => ({
      id: s.id,
      colorId: s.colorId,
      label: s.label,
      view: s.view,
      sceneType: s.sceneType,
      renderMode: s.renderMode,
      outputPath: s.outputPath,
      isPrimary: s.isPrimary,
      sortOrder: s.sortOrder,
      templateMockupItemId: s.templateMockupItemId,
      isDraftOnly: s.isDraftOnly,
    })),
    colorsById,
    variantColorLookup,
    scope: "DRAFT",
    sortOffset: 0,
  });
  const templateRows: ReturnType<typeof buildCustomMockupImageRows> = [];

  // Draft rows take priority; template rows fill gaps
  const draftColorKeys = new Set(
    draftRows.map((r) =>
      r.colorName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, ""),
    ),
  );
  const rows = [
    ...draftRows,
    ...templateRows.filter(
      (r) =>
        !draftColorKeys.has(
          r.colorName
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, ""),
        ),
    ),
  ];

  if (rows.length === 0) {
    throw new MockupGenerationError(
      "Không tìm thấy custom mockup nào cho các màu đã chọn.",
      400,
      "NO_CUSTOM_MOCKUP_ROWS",
    );
  }

  const completedCount = rows.filter((r) => r.compositeStatus === "completed").length;
  const hasPending = completedCount < rows.length;

  // Create the mockup job
  const mockupJob = await createMockupJobRetainingDesignAssets(draftDesign.designId, {
    generationKey,
    draftId: draft.id,
    draftDesignId: draftDesign.id,
    designId: draftDesign.designId,
    status: hasPending ? "running" : "completed",
    totalImages: rows.length,
    completedImages: completedCount,
    failedImages: 0,
    placementSnapshot: prepared.placementSnapshot,
    colorFilterIds: colorFilter.colorIds as Prisma.InputJsonValue,
    colorGroup: colorFilter.colorGroup,
  });

  // Write image rows
  await prisma.mockupImage.createMany({
    data: rows.map((row) => ({ mockupJobId: mockupJob.id, ...row })),
  });

  // Mark draft mockups as fresh
  await prisma.wizardDraft.update({
    where: { id: draft.id },
    data: { mockupsStale: false, mockupsStaleReason: null },
  });

  // Enqueue COMPOSITE renders for images that need it
  const pendingComposites = rows
    .map((row, i) => ({ row, idx: i }))
    .filter(({ row }) => row.compositeStatus === "pending");

  if (pendingComposites.length > 0) {
    const createdImages = await prisma.mockupImage.findMany({
      where: { mockupJobId: mockupJob.id },
      select: { id: true, sourceUrl: true, compositeStatus: true },
      orderBy: { sortOrder: "asc" },
    });
    console.log(
      `[generation.ts] mockupJobId: ${mockupJob.id}, createdImages count: ${createdImages.length}`,
    );
    const pendingImages = createdImages.filter((img) => img.compositeStatus === "pending");
    console.log(
      `[generation.ts] mockupJobId: ${mockupJob.id}, pendingImages count: ${pendingImages.length}`,
    );
    const compositeQueue = getMockupCompositeQueue();
    for (const image of pendingImages) {
      console.log(`[generation.ts] Enqueueing image: ${image.id}, sourceUrl: ${image.sourceUrl}`);
      await compositeQueue.add("composite-custom-mockup", {
        mockupImageId: image.id,
        sourceUrl: image.sourceUrl,
        designStoragePath: draftDesign.design.storagePath,
        placementData: {},
      });
    }
  }

  // Emit SSE progress event so frontend gets real-time update
  sseChannels.emit(draft.id, {
    type: "mockup.job.created",
    data: {
      jobId: mockupJob.id,
      draftDesignId: draftDesign.id,
      designId: draftDesign.designId,
      totalImages: rows.length,
      completedImages: completedCount,
      status: hasPending ? "running" : "completed",
      source: "custom",
    },
  });

  return {
    jobId: mockupJob.id,
    draftDesignId: draftDesign.id,
    designId: draftDesign.designId,
    designName: draftDesign.design.name,
    status: hasPending ? "running" : "completed",
    totalImages: rows.length,
    completedImages: completedCount,
    failedImages: 0,
  };
}

function getColorFilterForDraftDesign(
  context: MockupGenerationContext,
  draftDesignId: string | null,
  storeColors = context.draft.store?.colors ?? [],
  globalColorGroupOverrides: Map<string, EffectiveColorGroup> = new Map(),
): PairColorFilterResult {
  const { draft } = context;
  const publishUnit = draftDesignId
    ? getPublishUnitForDraftDesign(
        draftDesignId,
        draft.draftDesigns,
        draft.designPairs,
        draft.enabledColorIds,
      )
    : null;
  const unitColorIds = publishUnit
    ? publishUnit.type === "PAIR"
      ? publishUnit.pair.enabledColorIds
      : publishUnit.draftDesign.enabledColorIds
    : undefined;
  const filter = resolveColorFilterForDraftDesign({
    draftDesignId,
    selectedColorIds: unitColorIds ?? draft.enabledColorIds,
    storeColors,
    pairs: draft.designPairs ?? [],
    globalColorGroupOverrides,
  });

  assertColorFilterHasColors(filter);
  return filter;
}

function resolveVariantIdsForColorFilter(input: {
  enabledVariantIds: number[];
  variantColorLookup: Map<number, { colorName: string }>;
  storeColors: Array<{ id: string; name: string }>;
  colorFilter: PairColorFilterResult;
}): number[] {
  const colorNames = new Set(
    input.storeColors
      .filter((color) => input.colorFilter.colorIds.includes(color.id))
      .map((color) => normalizeColorName(color.name)),
  );
  const variantIds = input.enabledVariantIds.filter((variantId) => {
    const variantColor = input.variantColorLookup.get(variantId);
    return variantColor && colorNames.has(normalizeColorName(variantColor.colorName));
  });

  if (variantIds.length === 0) {
    throw new MockupGenerationError(
      `No enabled variants for ${input.colorFilter.colorGroup} colors`,
      400,
      "NO_VARIANTS_FOR_COLOR_GROUP",
    );
  }

  return variantIds;
}

function normalizeColorName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function validateCustomMockupCoverage(
  draft: MockupGenerationContext["draft"],
  template: NonNullable<MockupGenerationContext["draft"]["template"]>,
) {
  const selectedColorIds = new Set(draft.enabledColorIds);
  const [templatePicks, draftMockupItems] = await Promise.all([
    prisma.wizardDraftMockupLibraryPick.findMany({
      where: {
        draftId: draft.id,
        colorId: { in: draft.enabledColorIds },
      },
      orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      include: {
        color: true,
        templateMockupItem: {
          include: { mockup: true },
        },
      },
    }),
    prisma.wizardDraftMockupItem.findMany({
      where: {
        draftId: draft.id,
        colorId: { in: draft.enabledColorIds },
      },
      orderBy: [{ isPrimary: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      include: { color: true, mockup: true },
    }),
  ]);
  const picks = [
    // Draft-only rows are explicit listing overrides. Put them first so the
    // effective source for a color/view is the same one the renderer uses.
    ...draftMockupItems.map((item) => ({
      id: item.id,
      colorId: item.colorId,
      compositeRegionPx: item.compositeRegionPx,
      mockup: item.mockup,
      isDraftOnly: true,
      isPrimary: item.isPrimary,
      sortOrder: item.sortOrder,
    })),
    ...templatePicks.map((pick) => ({
      id: pick.id,
      colorId: pick.colorId,
      compositeRegionPx: pick.compositeRegionPx,
      mockup: pick.templateMockupItem.mockup,
      isDraftOnly: false,
      isPrimary: pick.isPrimary,
      sortOrder: pick.sortOrder,
    })),
  ].sort((a, b) => {
    if (a.colorId === b.colorId && a.isDraftOnly !== b.isDraftOnly) {
      return a.isDraftOnly ? -1 : 1;
    }
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.sortOrder - b.sortOrder;
  });

  if (picks.length === 0) {
    throw new MockupGenerationError(
      "Chưa chọn mockup nào cho listing này.",
      400,
      "NO_CUSTOM_MOCKUP_SELECTED",
    );
  }

  const coveredColorIds = new Set(picks.map((pick) => pick.colorId));
  const missingCustomColors = (draft.store?.colors ?? []).filter(
    (color) => selectedColorIds.has(color.id) && !coveredColorIds.has(color.id),
  );

  if (missingCustomColors.length > 0) {
    const missingColorNames = missingCustomColors.map((color) => color.name).join(", ");
    throw new MockupGenerationError(
      `Listing đang dùng Custom nhưng ${missingColorNames} chưa có mockup riêng. Màu này sẽ chưa thể tạo mockup cho tới khi bạn upload mockup riêng cho listing hoặc bỏ màu này khỏi listing.`,
      400,
      "CUSTOM_MOCKUP_MISSING_COLOR",
      {
        missingColorIds: missingCustomColors.map((color) => color.id),
        missingColorNames: missingCustomColors.map((color) => color.name),
      },
    );
  }

  // For each selected color, check if it has at least one COMPOSITE source with a region.
  const effectivePicks = picks.filter((pick, index) => {
    const key = `${pick.colorId}|${pick.mockup.view}`;
    return (
      picks.findIndex((candidate) => `${candidate.colorId}|${candidate.mockup.view}` === key) ===
      index
    );
  });
  const colorIds = [...new Set(effectivePicks.map((p) => p.colorId))];
  const colorsWithNoValidRegion = colorIds.filter((colorId) => {
    const picksForColor = effectivePicks.filter(
      (p) => p.colorId === colorId && p.mockup.renderMode === "COMPOSITE",
    );
    if (picksForColor.length === 0) return false; // No COMPOSITE picks = OK
    return picksForColor.every((p) => {
      const effective = normalizeCompositeRegionPx(
        p.compositeRegionPx ?? p.mockup.compositeRegionPx,
      );
      return !effective;
    });
  });

  if (colorsWithNoValidRegion.length > 0) {
    const missingPlacementColorNames = [
      ...new Set(
        colorsWithNoValidRegion
          .map((colorId) => draft.store?.colors.find((color) => color.id === colorId)?.name)
          .filter((name): name is string => Boolean(name)),
      ),
    ];
    throw new MockupGenerationError(
      `Có mockup chưa chỉnh vị trí: ${missingPlacementColorNames.join(", ")}. Hãy bấm "Chỉnh vị trí design" trước khi tạo Mockups.`,
      400,
      "CUSTOM_MOCKUP_MISSING_REGION",
      {
        missingColorNames: missingPlacementColorNames,
        missingColorIds: colorsWithNoValidRegion,
      },
    );
  }
}
