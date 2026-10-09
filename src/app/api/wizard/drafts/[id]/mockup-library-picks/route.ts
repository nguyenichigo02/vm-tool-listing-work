import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { normalizeCompositeRegionPx } from "@/lib/mockup/custom-library";
import { buildTemplateMockupPickPlan } from "@/lib/mockup/template-mockup-matching";
import { getWizardAccessState, WizardDraftLockedError } from "@/lib/wizard/publish-lock";

type DraftMockupAssignment = {
  mockupId: string;
  colorId: string;
  compositeRegionPx?: unknown;
  isPrimary?: boolean;
  sortOrder?: number;
};

class MockupPickInputError extends Error {}

/**
 * GET /api/wizard/drafts/[id]/mockup-library-picks
 * Returns current picks for the draft, auto-populating when empty.
 *
 * When the draft has no picks yet and the template is CUSTOM,
 * the handler automatically creates picks from eligible template mockup items
 * using exact-then-generic color matching. This prevents a cold-start
 * scenario where Step 3 loads with all mockups unselected and
 * mockup generation fails with NO_CUSTOM_MOCKUP_SELECTED.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("mockup_library");
  if (response) return response;

  const { id: draftId } = await params;

  const draft = await prisma.wizardDraft.findFirst({
    where: { id: draftId, tenantId: session.tenantId },
    select: {
      id: true,
      status: true,
      assetRetentionState: true,
      templateId: true,
      enabledColorIds: true,
      template: { select: { defaultMockupSource: true } },
      listings: {
        select: {
          status: true,
      assetRetentionState: true,
          activePublishAttemptId: true,
          publishJobs: { select: { status: true } },
        },
      },
    },
  });
  if (!draft) return NextResponse.json({ error: "Draft not found" }, { status: 404 });
  const access = getWizardAccessState({
    draftStatus: draft.status,
    assetRetentionState: draft.assetRetentionState,
    listings: draft.listings,
  });

  const existingPicks = await prisma.wizardDraftMockupLibraryPick.findMany({
    where: { draftId },
    select: { id: true },
  });

  // Auto-populate only when picks are empty and template is CUSTOM
  if (
    access.canEdit &&
    existingPicks.length === 0 &&
    draft.templateId &&
    draft.template?.defaultMockupSource === "CUSTOM" &&
    (draft.enabledColorIds?.length ?? 0) > 0
  ) {
    const templateMockupItems = await prisma.templateMockupItem.findMany({
      where: {
        templateId: draft.templateId,
        archivedAt: null,
        mockup: { renderMode: "COMPOSITE", isActive: true, deletedAt: null },
      },
      include: { mockup: true },
    });

    if (templateMockupItems.length > 0) {
      const plan = buildTemplateMockupPickPlan({
        selectedColorIds: draft.enabledColorIds ?? [],
        templateMockupItems: templateMockupItems.map((item) => ({
          id: item.id,
          appliesToColorIds: item.appliesToColorIds,
          sortOrder: item.sortOrder,
          isPrimary: item.isPrimary,
          createdAt: item.createdAt,
        })),
        existingPicks: [], // empty — all picks are new
      });

      if (plan.create.length > 0) {
        await prisma.wizardDraftMockupLibraryPick.createMany({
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
  }

  const picks = await loadDraftMockupPicks(draftId);

  return NextResponse.json({ picks });
}

/**
 * PUT /api/wizard/drafts/[id]/mockup-library-picks
 * Replace selected template mockup items for enabled colors, reconcile
 * listing-only mockups, and optionally update compositeRegionPx on picks.
 *
 * Body: {
 *   templateMockupItemIds?: string[],
 *   draftMockupAssignments?: Array<{ mockupId, colorId, compositeRegionPx? }>,
 *   placementsByPickId?: Record<string, { x, y, width, height, rotationDeg, imageWidth, imageHeight }>
 * }
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("mockup_library");
  if (response) return response;

  const { id: draftId } = await params;
  const draft = await prisma.wizardDraft.findFirst({
    where: { id: draftId, tenantId: session.tenantId },
    select: {
      id: true,
      status: true,
      assetRetentionState: true,
      templateId: true,
      storeId: true,
      enabledColorIds: true,
      listings: {
        select: {
          status: true,
      assetRetentionState: true,
          activePublishAttemptId: true,
          publishJobs: { select: { status: true } },
        },
      },
    },
  });
  if (!draft) return NextResponse.json({ error: "Draft not found" }, { status: 404 });
  const access = getWizardAccessState({
    draftStatus: draft.status,
    assetRetentionState: draft.assetRetentionState,
    listings: draft.listings,
  });
  if (access.state !== "EDITABLE") {
    const error = new WizardDraftLockedError(access.state);
    return NextResponse.json({ error: error.message, code: error.code, state: error.state }, { status: 409 });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Request body is invalid" }, { status: 400 });
  }

  let templateMockupItemIds: string[] | undefined;
  let draftMockupAssignments: DraftMockupAssignment[] | undefined;
  let placementsByPickId: Record<string, unknown> | undefined;
  try {
    templateMockupItemIds = parseTemplateMockupItemIds(
      (body as Record<string, unknown>).templateMockupItemIds,
    );
    draftMockupAssignments = parseDraftMockupAssignments(
      (body as Record<string, unknown>).draftMockupAssignments,
    );
    placementsByPickId = parsePlacementsByPickId(
      (body as Record<string, unknown>).placementsByPickId,
    );
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Mockup pick payload is invalid" },
      { status: 400 },
    );
  }

  const shouldMarkMockupsStale =
    draftMockupAssignments !== undefined ||
    placementsByPickId !== undefined ||
    (templateMockupItemIds !== undefined && templateMockupItemIds.length > 0);

  try {
    await prisma.$transaction(async (tx) => {
    // Apply placement updates if provided
    if (placementsByPickId && typeof placementsByPickId === "object") {
      for (const [pickId, raw] of Object.entries(placementsByPickId)) {
        const normalized = normalizeCompositeRegionPx(raw);
        if (!normalized) {
          throw new MockupPickInputError(`Invalid compositeRegionPx for pick ${pickId}`);
        }

        const templatePick = await tx.wizardDraftMockupLibraryPick.findFirst({
          where: { id: pickId, draftId },
          select: { id: true },
        });
        if (templatePick) {
          await tx.wizardDraftMockupLibraryPick.update({
            where: { id: templatePick.id },
            data: { compositeRegionPx: normalized as unknown as Prisma.InputJsonValue },
          });
          continue;
        }

        const draftPick = await tx.wizardDraftMockupItem.findFirst({
          where: { id: pickId, draftId },
          select: { id: true },
        });
        if (!draftPick) {
          throw new MockupPickInputError(`Mockup pick ${pickId} does not belong to this draft`);
        }
        await tx.wizardDraftMockupItem.update({
          where: { id: draftPick.id },
          data: { compositeRegionPx: normalized as unknown as Prisma.InputJsonValue },
        });
      }
    }

    // Reconcile listing-only mockups when the client sends the complete set.
    // These rows never touch template_mockup_items.
    if (draftMockupAssignments !== undefined) {
      if (!draft.storeId) {
        throw new MockupPickInputError("Draft has no store selected");
      }

      const assignmentsByKey = new Map<string, DraftMockupAssignment>();
      for (const assignment of draftMockupAssignments) {
        assignmentsByKey.set(`${assignment.mockupId}:${assignment.colorId}`, assignment);
      }
      const assignments = [...assignmentsByKey.values()];
      const colorIds = [...new Set(assignments.map((assignment) => assignment.colorId))];
      const mockupIds = [...new Set(assignments.map((assignment) => assignment.mockupId))];

      const [colors, mockups, existingDraftItems] = await Promise.all([
        tx.storeColor.findMany({
          where: { id: { in: colorIds }, storeId: draft.storeId },
          select: { id: true },
        }),
        tx.mockupLibraryItem.findMany({
          where: {
            id: { in: mockupIds },
            tenantId: session.tenantId,
            storeId: draft.storeId,
            isActive: true,
            deletedAt: null,
            renderMode: "COMPOSITE",
          },
          select: { id: true },
        }),
        tx.wizardDraftMockupItem.findMany({
          where: { draftId },
          select: {
            id: true,
            mockupId: true,
            colorId: true,
            isPrimary: true,
            sortOrder: true,
            compositeRegionPx: true,
          },
        }),
      ]);

      const validColorIds = new Set(colors.map((color) => color.id));
      const selectedColorIds = new Set(draft.enabledColorIds ?? []);
      const invalidColors = colorIds.filter(
        (colorId) => !validColorIds.has(colorId) || !selectedColorIds.has(colorId),
      );
      if (invalidColors.length > 0) {
        throw new MockupPickInputError(
          `Draft mockup assignments contain colors that are not selected in this listing: ${invalidColors.join(", ")}`,
        );
      }

      const validMockupIds = new Set(mockups.map((mockup) => mockup.id));
      const invalidMockups = mockupIds.filter((mockupId) => !validMockupIds.has(mockupId));
      if (invalidMockups.length > 0) {
        throw new MockupPickInputError(
          `Draft mockup assignments contain invalid mockups: ${invalidMockups.join(", ")}`,
        );
      }

      const existingByKey = new Map(
        existingDraftItems.map((item) => [`${item.mockupId}:${item.colorId}`, item]),
      );
      const desiredKeys = new Set(assignments.map((assignment) => `${assignment.mockupId}:${assignment.colorId}`));
      const deleteIds = existingDraftItems
        .filter((item) => !desiredKeys.has(`${item.mockupId}:${item.colorId}`))
        .map((item) => item.id);
      if (deleteIds.length > 0) {
        await tx.wizardDraftMockupItem.deleteMany({ where: { id: { in: deleteIds } } });
      }

      for (const [index, assignment] of assignments.entries()) {
        const key = `${assignment.mockupId}:${assignment.colorId}`;
        const existing = existingByKey.get(key);
        const isPrimary = assignment.isPrimary ?? existing?.isPrimary ?? index === 0;
        const sortOrder = assignment.sortOrder ?? existing?.sortOrder ?? index;
        const regionData = assignment.compositeRegionPx === undefined
          ? {}
          : {
              compositeRegionPx:
                assignment.compositeRegionPx === null
                  ? Prisma.JsonNull
                  : (assignment.compositeRegionPx as Prisma.InputJsonValue),
            };

        await tx.wizardDraftMockupItem.upsert({
          where: {
            draftId_mockupId_colorId: {
              draftId,
              mockupId: assignment.mockupId,
              colorId: assignment.colorId,
            },
          },
          update: { isPrimary, sortOrder, ...regionData },
          create: {
            draftId,
            mockupId: assignment.mockupId,
            colorId: assignment.colorId,
            isPrimary,
            sortOrder,
            compositeRegionPx:
              assignment.compositeRegionPx === undefined || assignment.compositeRegionPx === null
                ? Prisma.JsonNull
                : (assignment.compositeRegionPx as Prisma.InputJsonValue),
          },
        });
      }
    }

    // Rebuild picks from templateMockupItemIds if provided
    if (Array.isArray(templateMockupItemIds) && templateMockupItemIds.length > 0) {
      const uniqueTemplateMockupItemIds = [...new Set(templateMockupItemIds)];

      const templateMockupItems = await tx.templateMockupItem.findMany({
        where: {
          id: { in: uniqueTemplateMockupItemIds },
          templateId: draft.templateId ?? "",
          archivedAt: null,
          template: { store: { tenantId: session.tenantId } },
          mockup: { renderMode: "COMPOSITE", isActive: true, deletedAt: null },
        },
        include: { mockup: true },
      });

      const foundIds = new Set(templateMockupItems.map((item) => item.id));
      const invalid = uniqueTemplateMockupItemIds.filter((id) => !foundIds.has(id));
      if (invalid.length > 0) {
        throw new MockupPickInputError(
          `Invalid or ineligible template mockup item IDs: ${invalid.join(", ")}`,
        );
      }

      const existingPicks = await tx.wizardDraftMockupLibraryPick.findMany({
        where: { draftId },
        select: { id: true, templateMockupItemId: true, colorId: true, compositeRegionPx: true },
      });

      const plan = buildTemplateMockupPickPlan({
        selectedColorIds: draft.enabledColorIds ?? [],
        templateMockupItems: templateMockupItems.map((item) => ({
          id: item.id,
          appliesToColorIds: item.appliesToColorIds,
          sortOrder: item.sortOrder,
          isPrimary: item.isPrimary,
          createdAt: item.createdAt,
        })),
        existingPicks: existingPicks.map((pick) => ({
          id: pick.id,
          templateMockupItemId: pick.templateMockupItemId,
          colorId: pick.colorId,
          compositeRegionPx: pick.compositeRegionPx,
        })),
      });

      if (plan.deleteIds.length > 0) {
        await tx.wizardDraftMockupLibraryPick.deleteMany({ where: { id: { in: plan.deleteIds } } });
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

    if (shouldMarkMockupsStale) {
      await tx.wizardDraft.update({
        where: { id: draftId },
        data: {
          mockupsStale: true,
          mockupsStaleReason: "mockup_source_changed",
        },
      });
    }
    });
  } catch (error) {
    if (error instanceof MockupPickInputError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  // Return updated picks
  const updatedPicks = await loadDraftMockupPicks(draftId);

  await logAudit({
    tenantId: session.tenantId,
    action: "wizard.mockup-picks.updated",
    resourceType: "wizard_draft",
    resourceId: draftId,
    actorUserId: session.id,
    metadata: {
      templateMockupItemIds,
      draftMockupAssignments: draftMockupAssignments?.map(({ mockupId, colorId }) => ({ mockupId, colorId })),
    },
  });

  return NextResponse.json({ picks: updatedPicks });
}

function parseTemplateMockupItemIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id)) {
    throw new MockupPickInputError("templateMockupItemIds must be an array of IDs");
  }
  return value;
}

function parseDraftMockupAssignments(value: unknown): DraftMockupAssignment[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new MockupPickInputError("draftMockupAssignments must be an array");
  }

  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object") {
      throw new MockupPickInputError(`draftMockupAssignments[${index}] is invalid`);
    }
    const entry = raw as Record<string, unknown>;
    const mockupId = typeof entry.mockupId === "string" ? entry.mockupId.trim() : "";
    const colorId = typeof entry.colorId === "string" ? entry.colorId.trim() : "";
    if (!mockupId || !colorId) {
      throw new MockupPickInputError(`draftMockupAssignments[${index}] needs mockupId and colorId`);
    }

    let compositeRegionPx: unknown;
    if (entry.compositeRegionPx !== undefined) {
      if (entry.compositeRegionPx !== null) {
        compositeRegionPx = normalizeCompositeRegionPx(entry.compositeRegionPx);
        if (!compositeRegionPx) {
          throw new MockupPickInputError(
            `draftMockupAssignments[${index}].compositeRegionPx is invalid`,
          );
        }
      } else {
        compositeRegionPx = null;
      }
    }

    const sortOrder = entry.sortOrder === undefined ? undefined : Number(entry.sortOrder);
    if (sortOrder !== undefined && !Number.isInteger(sortOrder)) {
      throw new MockupPickInputError(`draftMockupAssignments[${index}].sortOrder is invalid`);
    }
    const isPrimary = entry.isPrimary === undefined ? undefined : entry.isPrimary;
    if (isPrimary !== undefined && typeof isPrimary !== "boolean") {
      throw new MockupPickInputError(`draftMockupAssignments[${index}].isPrimary is invalid`);
    }

    return {
      mockupId,
      colorId,
      compositeRegionPx,
      sortOrder,
      isPrimary,
    };
  });
}

function parsePlacementsByPickId(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MockupPickInputError("placementsByPickId must be an object");
  }
  return value as Record<string, unknown>;
}

async function loadDraftMockupPicks(draftId: string) {
  const [libraryPicks, draftItems] = await Promise.all([
    prisma.wizardDraftMockupLibraryPick.findMany({
      where: { draftId },
      include: {
        color: true,
        templateMockupItem: { include: { mockup: true } },
      },
    }),
    prisma.wizardDraftMockupItem.findMany({
      where: { draftId },
      include: { color: true, mockup: true },
    }),
  ]);

  return [
    ...libraryPicks.map((pick) => ({
      ...pick,
      sourceScope: "TEMPLATE" as const,
      mockup: pick.templateMockupItem.mockup,
    })),
    ...draftItems.map((item) => ({
      ...item,
      sourceScope: "DRAFT" as const,
      templateMockupItem: null,
    })),
  ].sort((a, b) => {
    // A draft-only mockup is an explicit per-listing override. Keep it ahead
    // of the reusable template source even when both rows are primary.
    if (a.sourceScope !== b.sourceScope) return a.sourceScope === "DRAFT" ? -1 : 1;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    const aCreated = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime();
    const bCreated = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime();
    return aCreated - bCreated || a.id.localeCompare(b.id);
  });
}
