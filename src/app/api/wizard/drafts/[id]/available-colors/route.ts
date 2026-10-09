import type { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { buildTemplateMockupPickPlan } from "@/lib/mockup/template-mockup-matching";
import { getClientForStore } from "@/lib/printify/account";
import { catalogRefreshPendingResponse } from "@/lib/printify/catalog-http-response";
import { CatalogUnavailableError } from "@/lib/printify/catalog-types";
import { normalizeColorKey } from "@/lib/printify/catalog-variant-lookup";
import { readVariantCatalogForSelectionWithStatus } from "@/lib/printify/variant-catalog";
import { buildAvailableWizardColors } from "@/lib/wizard/available-colors";
import { getWizardAccessState, WizardDraftLockedError } from "@/lib/wizard/publish-lock";
import { getPairedDraftDesignIds, getPublishUnitColorUnion } from "@/lib/wizard/publish-units";

export const runtime = "nodejs";

/**
 * GET  /api/wizard/drafts/:id/available-colors
 *
 * Returns the complete color catalog for the draft's blueprint/provider. The
 * template colors are marked for the default list; other catalog colors are
 * returned as addable options without changing TemplateColor membership.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: draftId } = await params;
  const loaded = await loadDraftColorContext(draftId, session.tenantId);
  if (!loaded) return NextResponse.json({ error: "Draft not found" }, { status: 404 });
  if (!loaded.template || !loaded.draft.storeId || !loaded.draft.store) {
    return NextResponse.json(
      { error: "Draft template or store is not configured" },
      { status: 422 },
    );
  }
  const template = loaded.template;
  const store = loaded.draft.store;
  const storeId = loaded.draft.storeId;

  try {
    const catalog = await readCatalogForContext(storeId, session.tenantId, template);
    const colors = buildAvailableWizardColors({
      variants: catalog.variants,
      storeColors: store.colors,
      templateColors: template.colors.map((entry) => ({
        id: entry.color.id,
        colorId: entry.color.id,
        name: entry.color.name,
        enabled: entry.color.enabled,
        sortOrder: entry.sortOrder,
      })),
      selectedColorIds: loaded.draft.enabledColorIds ?? [],
      enabledSizes: loaded.draft.enabledSizes ?? template.enabledSizes,
      enabledSizesByColor:
        readSizeMap(loaded.draft.enabledSizesByColor) ?? readSizeMap(template.enabledSizesByColor),
      templateMockupItems: template.mockupItems,
      draftMockupColorIds: loaded.draft.draftMockupItems.map((item) => item.colorId),
    });

    return NextResponse.json(
      {
        colors,
        freshness: catalog.catalogFreshness,
        catalogFreshness: catalog.catalogFreshness,
        commercialCacheComplete: catalog.commercialCacheComplete,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return colorCatalogErrorResponse(error);
  }
}

/**
 * POST /api/wizard/drafts/:id/available-colors
 *
 * Registers one catalog color as a StoreColor, selects it for the draft, and
 * synchronizes Custom template picks in the same transaction. A missing Custom
 * source is intentionally allowed: Step 3 then exposes the color-specific
 * upload action and generation remains blocked until coverage exists.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await validateSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { id: draftId } = await params;
  const loaded = await loadDraftColorContext(draftId, session.tenantId);
  if (!loaded) return NextResponse.json({ error: "Draft not found" }, { status: 404 });
  if (!loaded.template || !loaded.draft.storeId || !loaded.draft.store) {
    return NextResponse.json(
      { error: "Draft template or store is not configured" },
      { status: 422 },
    );
  }
  const template = loaded.template;
  const store = loaded.draft.store;
  const storeId = loaded.draft.storeId;

  const access = getWizardAccessState({
    draftStatus: loaded.draft.status,
    assetRetentionState: loaded.draft.assetRetentionState,
    listings: loaded.draft.listings,
  });
  if (access.state !== "EDITABLE") {
    const error = new WizardDraftLockedError(access.state);
    return NextResponse.json(
      { error: error.message, code: error.code, state: error.state },
      { status: 409 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON" }, { status: 400 });
  }
  const catalogColorKey =
    typeof body === "object" && body !== null && "catalogColorKey" in body
      ? normalizeColorKey(String((body as { catalogColorKey?: unknown }).catalogColorKey ?? ""))
      : "";
  const unitType =
    typeof body === "object" && body !== null && "unitType" in body
      ? String((body as { unitType?: unknown }).unitType ?? "")
      : "";
  const unitId =
    typeof body === "object" && body !== null && "unitId" in body
      ? String((body as { unitId?: unknown }).unitId ?? "")
      : "";
  if ((unitType || unitId) && (!unitId || (unitType !== "PAIR" && unitType !== "DESIGN"))) {
    return NextResponse.json({ error: "Valid unitType and unitId are required" }, { status: 400 });
  }
  if (!catalogColorKey) {
    return NextResponse.json({ error: "catalogColorKey is required" }, { status: 400 });
  }

  try {
    const catalog = await readCatalogForContext(storeId, session.tenantId, template);
    const availableColors = buildAvailableWizardColors({
      variants: catalog.variants,
      storeColors: store.colors,
      templateColors: template.colors.map((entry) => ({
        id: entry.color.id,
        colorId: entry.color.id,
        name: entry.color.name,
        enabled: entry.color.enabled,
        sortOrder: entry.sortOrder,
      })),
      selectedColorIds: loaded.draft.enabledColorIds ?? [],
      enabledSizes: loaded.draft.enabledSizes ?? template.enabledSizes,
      enabledSizesByColor:
        readSizeMap(loaded.draft.enabledSizesByColor) ?? readSizeMap(template.enabledSizesByColor),
      templateMockupItems: template.mockupItems,
      draftMockupColorIds: loaded.draft.draftMockupItems.map((item) => item.colorId),
    });
    const candidate = availableColors.find((color) => color.catalogColorKey === catalogColorKey);
    if (!candidate) {
      return NextResponse.json(
        { error: "Color is not available in the selected catalog" },
        { status: 404 },
      );
    }

    const storeColorByKey = new Map(
      store.colors.map((color) => [normalizeColorKey(color.name), color]),
    );
    const existingColor = storeColorByKey.get(candidate.catalogColorKey) ?? null;
    const currentSizeMap = readSizeMap(loaded.draft.enabledSizesByColor) ?? {};
    const currentStoreColorIds = new Set(store.colors.map((color) => color.id));

    const result = await prisma.$transaction(async (tx) => {
      const storeColor = existingColor
        ? await tx.storeColor.update({
            where: { id: existingColor.id },
            data: {
              enabled: true,
              hex: candidate.hex,
              printifyColorId: candidate.printifyColorId,
            },
          })
        : await tx.storeColor.upsert({
            where: {
              storeId_name: {
                storeId,
                name: candidate.name,
              },
            },
            create: {
              storeId,
              name: candidate.name,
              hex: candidate.hex,
              printifyColorId: candidate.printifyColorId,
              enabled: true,
              sortOrder:
                store.colors.length > 0
                  ? Math.max(...store.colors.map((color) => color.sortOrder)) + 1
                  : 0,
            },
            update: {
              enabled: true,
              hex: candidate.hex,
              printifyColorId: candidate.printifyColorId,
            },
          });

      let unitEnabledColorIds: string[];
      let selectedColorIds: string[];
      if (unitType === "PAIR") {
        const pair = loaded.draft.designPairs.find((entry) => entry.id === unitId);
        if (!pair) throw new Error("Publish unit not found");
        unitEnabledColorIds = [...new Set([...pair.enabledColorIds, storeColor.id])];
        await tx.wizardDraftDesignPair.update({
          where: { id: pair.id },
          data: { enabledColorIds: unitEnabledColorIds },
        });
      } else if (unitType === "DESIGN") {
        const pairedIds = getPairedDraftDesignIds(loaded.draft.designPairs);
        const draftDesign = loaded.draft.draftDesigns.find((entry) => entry.id === unitId);
        if (!draftDesign || pairedIds.has(unitId)) throw new Error("Publish unit not found");
        unitEnabledColorIds = [...new Set([...draftDesign.enabledColorIds, storeColor.id])];
        await tx.wizardDraftDesign.update({
          where: { id: draftDesign.id },
          data: { enabledColorIds: unitEnabledColorIds },
        });
      } else {
        unitEnabledColorIds = [
          ...new Set([
            ...(loaded.draft.enabledColorIds ?? []).filter((colorId) =>
              currentStoreColorIds.has(colorId),
            ),
            storeColor.id,
          ]),
        ];
        await Promise.all([
          tx.wizardDraftDesign.updateMany({
            where: { draftId },
            data: { enabledColorIds: unitEnabledColorIds },
          }),
          tx.wizardDraftDesignPair.updateMany({
            where: { draftId },
            data: { enabledColorIds: unitEnabledColorIds },
          }),
        ]);
      }
      const [nextDraftDesigns, nextDesignPairs] = await Promise.all([
        tx.wizardDraftDesign.findMany({
          where: { draftId },
          select: { id: true, enabledColorIds: true },
        }),
        tx.wizardDraftDesignPair.findMany({
          where: { draftId },
          select: {
            id: true,
            baseName: true,
            lightDraftDesignId: true,
            darkDraftDesignId: true,
            enabledColorIds: true,
          },
        }),
      ]);
      selectedColorIds = getPublishUnitColorUnion(nextDraftDesigns, nextDesignPairs);
      const nextSizeMap: Record<string, string[]> = { ...currentSizeMap };
      if (
        !Array.isArray(nextSizeMap[storeColor.name]) ||
        nextSizeMap[storeColor.name].length === 0
      ) {
        nextSizeMap[storeColor.name] =
          candidate.defaultSizes.length > 0 ? candidate.defaultSizes : candidate.availableSizes;
      }
      const enabledSizes = [
        ...new Set(
          Object.values(nextSizeMap)
            .filter((sizes): sizes is string[] => Array.isArray(sizes))
            .flat(),
        ),
      ];

      if (template.defaultMockupSource === "CUSTOM") {
        const existingPicks = await tx.wizardDraftMockupLibraryPick.findMany({
          where: { draftId },
          select: { id: true, templateMockupItemId: true, colorId: true, compositeRegionPx: true },
        });
        const plan = buildTemplateMockupPickPlan({
          selectedColorIds,
          templateMockupItems: template.mockupItems,
          existingPicks,
        });

        if (plan.deleteIds.length > 0) {
          await tx.wizardDraftMockupLibraryPick.deleteMany({
            where: { id: { in: plan.deleteIds } },
          });
        }
        for (const entry of plan.update) {
          await tx.wizardDraftMockupLibraryPick.update({
            where: { id: entry.id },
            data: { sortOrder: entry.sortOrder, isPrimary: entry.isPrimary },
          });
        }
        if (plan.create.length > 0) {
          await tx.wizardDraftMockupLibraryPick.createMany({
            data: plan.create.map((entry) => ({
              draftId,
              templateMockupItemId: entry.templateMockupItemId,
              colorId: entry.colorId,
              sortOrder: entry.sortOrder,
              isPrimary: entry.isPrimary,
            })),
          });
        }
      }

      const updatedDraft = await tx.wizardDraft.update({
        where: { id: draftId },
        data: {
          templateId: loaded.draft.templateId ?? template.id,
          enabledColorIds: selectedColorIds,
          enabledSizes,
          enabledSizesByColor: nextSizeMap as Prisma.InputJsonValue,
          mockupsStale: true,
          mockupsStaleReason: "colors_changed",
        },
        select: { enabledColorIds: true, enabledSizes: true, enabledSizesByColor: true },
      });

      return { storeColor, updatedDraft, unitEnabledColorIds };
    });

    const finalColors = buildAvailableWizardColors({
      variants: catalog.variants,
      storeColors: [...store.colors, result.storeColor],
      templateColors: template.colors.map((entry) => ({
        id: entry.color.id,
        colorId: entry.color.id,
        name: entry.color.name,
        enabled: entry.color.enabled,
        sortOrder: entry.sortOrder,
      })),
      selectedColorIds: result.updatedDraft.enabledColorIds,
      enabledSizes: result.updatedDraft.enabledSizes,
      enabledSizesByColor: readSizeMap(result.updatedDraft.enabledSizesByColor),
      templateMockupItems: template.mockupItems,
      draftMockupColorIds: loaded.draft.draftMockupItems.map((item) => item.colorId),
    });
    const registeredColor = finalColors.find(
      (color) => color.storeColorId === result.storeColor.id,
    ) ?? {
      ...candidate,
      storeColorId: result.storeColor.id,
      isSelected: true,
    };

    return NextResponse.json(
      {
        color: {
          id: result.storeColor.id,
          name: result.storeColor.name,
          hex: result.storeColor.hex,
          colorGroup: result.storeColor.colorGroup,
          enabled: result.storeColor.enabled,
          sortOrder: result.storeColor.sortOrder,
        },
        enabledColorIds: result.updatedDraft.enabledColorIds,
        unitEnabledColorIds: result.unitEnabledColorIds,
        enabledSizes: result.updatedDraft.enabledSizes,
        enabledSizesByColor: result.updatedDraft.enabledSizesByColor,
        customMockupCoverage: registeredColor.customMockupCoverage,
        requiresUpload:
          template.defaultMockupSource === "CUSTOM" &&
          registeredColor.customMockupCoverage === "missing",
      },
      { status: existingColor ? 200 : 201 },
    );
  } catch (error) {
    if (error instanceof CatalogUnavailableError) return catalogRefreshPendingResponse(error);
    console.error("[wizard available colors] color registration failed:", error);
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Không thể thêm màu vào listing",
        code: "COLOR_REGISTRATION_FAILED",
      },
      { status: 500 },
    );
  }
}

async function loadDraftColorContext(draftId: string, tenantId: string) {
  const draft = await prisma.wizardDraft.findFirst({
    where: { id: draftId, tenantId },
    include: {
      draftMockupItems: {
        select: { colorId: true },
      },
      draftDesigns: {
        select: { id: true, enabledColorIds: true },
      },
      designPairs: {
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
            where: {
              archivedAt: null,
              mockup: { renderMode: "COMPOSITE", isActive: true, deletedAt: null },
            },
            select: {
              id: true,
              appliesToColorIds: true,
              sortOrder: true,
              isPrimary: true,
              createdAt: true,
            },
          },
        },
      },
      store: {
        include: {
          colors: { orderBy: { sortOrder: "asc" } },
        },
      },
      listings: {
        select: {
          status: true,
          activePublishAttemptId: true,
          publishJobs: { select: { status: true } },
        },
      },
    },
  });
  if (!draft) return null;

  const template =
    draft.template ??
    (draft.storeId
      ? await prisma.storeMockupTemplate.findFirst({
          where: { storeId: draft.storeId, isDefault: true, store: { tenantId } },
          include: {
            colors: { include: { color: true } },
            mockupItems: {
              where: {
                archivedAt: null,
                mockup: { renderMode: "COMPOSITE", isActive: true, deletedAt: null },
              },
              select: {
                id: true,
                appliesToColorIds: true,
                sortOrder: true,
                isPrimary: true,
                createdAt: true,
              },
            },
          },
        })
      : null);

  return { draft, template };
}

async function readCatalogForContext(
  storeId: string,
  tenantId: string,
  template: NonNullable<Awaited<ReturnType<typeof loadDraftColorContext>>>["template"],
) {
  if (!template) throw new Error("Template not found");
  const account = await getClientForStore(storeId);
  try {
    return await readVariantCatalogForSelectionWithStatus(
      {
        printifyShopId: account.printifyShopId,
        tenantId,
        blueprintId: template.printifyBlueprintId,
        printProviderId: template.printifyPrintProviderId,
        preferredAccountId: account.merchantAccountId,
      },
      undefined,
      {
        allowStaleCommercialRows: true,
        assumeAvailableWhenCommercialCacheStale: true,
      },
    );
  } finally {
    account.close();
  }
}

function readSizeMap(value: unknown): Record<string, string[]> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (Array.isArray(raw)) {
      result[key] = raw.filter((size): size is string => typeof size === "string");
    }
  }
  return result;
}

function colorCatalogErrorResponse(error: unknown): NextResponse {
  if (error instanceof CatalogUnavailableError) return catalogRefreshPendingResponse(error);
  console.error("[wizard available colors] catalog read failed:", error);
  return NextResponse.json(
    {
      error: error instanceof Error ? error.message : "Không tải được màu từ Printify",
      code: "COLOR_CATALOG_UNAVAILABLE",
    },
    { status: 502 },
  );
}
