import { prisma } from "@/lib/db";
import {
  type BatchMockupJobFailure,
  type BatchMockupJobResult,
  createCustomMockupJobForDraftDesign,
  createMockupJobForDraftDesign,
  loadMockupGenerationContext,
  type MockupGenerationContext,
  MockupGenerationError,
  type PreparedMockupGeneration,
  prepareMockupGeneration,
} from "@/lib/mockup/generation";
import {
  buildMockupGenerationKey,
  buildMockupGenerationScopeKey,
  buildMockupJobGenerationKey,
  createOrReuseGenerationJob,
} from "@/lib/mockup/generation-request";
import { buildTemplateMockupPickPlan } from "@/lib/mockup/template-mockup-matching";

function resolveEffectiveColorIdsForDraftDesign(
  context: MockupGenerationContext,
  draftDesign: MockupGenerationContext["draft"]["draftDesigns"][number],
): string[] {
  const { draft } = context;
  const pair = draft.designPairs.find(
    (p) => p.lightDraftDesignId === draftDesign.id || p.darkDraftDesignId === draftDesign.id,
  );
  if (pair) {
    return pair.enabledColorIds.length > 0 ? pair.enabledColorIds : draft.enabledColorIds;
  }
  return draftDesign.enabledColorIds.length > 0
    ? draftDesign.enabledColorIds
    : draft.enabledColorIds;
}

/**
 * Per-design generation configuration hash so tweaking colors on 1 listing
 * ONLY regenerates that listing's mockups while reusing all unchanged designs in 0ms.
 */
function buildDesignGenerationConfiguration(
  context: MockupGenerationContext,
  prepared: PreparedMockupGeneration,
  draftDesign: MockupGenerationContext["draft"]["draftDesigns"][number],
) {
  const { draft } = context;
  const unitColorIds = resolveEffectiveColorIdsForDraftDesign(context, draftDesign);
  const unitColorIdSet = new Set(unitColorIds);
  const pair = draft.designPairs.find(
    (p) => p.lightDraftDesignId === draftDesign.id || p.darkDraftDesignId === draftDesign.id,
  );
  const unitColors = prepared.effectiveStoreColors.filter((c) => unitColorIdSet.has(c.id));
  const unitColorNames = new Set(unitColors.map((c) => c.name));

  return {
    draftId: draft.id,
    templateId: prepared.template.id,
    templateSource: prepared.template.defaultMockupSource,
    placement: prepared.placementSnapshot,
    draftDesign: {
      draftDesignId: draftDesign.id,
      designId: draftDesign.designId,
      designUpdatedAt: draftDesign.design.updatedAt,
      storagePath: draftDesign.design.storagePath,
    },
    pairRole: pair
      ? pair.lightDraftDesignId === draftDesign.id
        ? "LIGHT"
        : "DARK"
      : "INDEPENDENT",
    unitColorIds,
    picks: draft.mockupLibraryPicks.filter((pick) => unitColorIdSet.has(pick.colorId)),
    draftMockups: draft.draftMockupItems.filter((item) => unitColorIdSet.has(item.colorId)),
    colors: unitColors.map((color) => ({
      id: color.id,
      name: color.name,
      hex: color.hex,
      colorGroup: color.colorGroup,
    })),
    globalColorGroups: Array.from(prepared.globalColorGroupOverrides.entries()),
    variantColors: Array.from(prepared.variantColorLookup.entries()).filter(([, entry]) =>
      unitColorNames.has(entry.colorName),
    ),
  };
}

function toBatchResult(
  job: {
    id: string;
    draftDesignId: string | null;
    designId: string | null;
    status: string;
    totalImages: number;
    completedImages: number;
    failedImages: number;
  },
  draftDesign: MockupGenerationContext["draft"]["draftDesigns"][number],
): BatchMockupJobResult {
  return {
    jobId: job.id,
    draftDesignId: job.draftDesignId,
    designId: job.designId ?? draftDesign.designId,
    designName: draftDesign.design.name,
    status: job.status,
    totalImages: job.totalImages,
    completedImages: job.completedImages,
    failedImages: job.failedImages,
  };
}

/**
 * Auto-seed WizardDraftMockupLibraryPick from the template's active COMPOSITE mockups
 * when a CUSTOM-mockup draft has 0 picks yet (e.g. drafts created directly at Step 5 from Auto Queue).
 */
async function ensureDefaultMockupLibraryPicksForDraft(draftId: string, tenantId: string) {
  const draft = await prisma.wizardDraft.findFirst({
    where: { id: draftId, tenantId },
    select: {
      id: true,
      templateId: true,
      enabledColorIds: true,
      template: { select: { defaultMockupSource: true } },
    },
  });
  if (
    !draft ||
    !draft.templateId ||
    draft.template?.defaultMockupSource !== "CUSTOM" ||
    (draft.enabledColorIds?.length ?? 0) === 0
  ) {
    return;
  }

  const existingCount = await prisma.wizardDraftMockupLibraryPick.count({
    where: { draftId },
  });
  if (existingCount > 0) return;

  const templateMockupItems = await prisma.templateMockupItem.findMany({
    where: {
      templateId: draft.templateId,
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
  });
  if (templateMockupItems.length === 0) return;

  const plan = buildTemplateMockupPickPlan({
    selectedColorIds: draft.enabledColorIds ?? [],
    templateMockupItems,
    existingPicks: [],
  });
  if (plan.create.length === 0) return;

  await prisma.wizardDraftMockupLibraryPick.createMany({
    data: plan.create.map((entry) => ({
      draftId,
      templateMockupItemId: entry.templateMockupItemId,
      colorId: entry.colorId,
      sortOrder: entry.sortOrder,
      isPrimary: entry.isPrimary,
    })),
    skipDuplicates: true,
  });
}

/**
 * Enqueue (or reuse) batch mockup generation jobs for every design in a WizardDraft.
 * Runs draftDesign job creation in parallel for fast startup.
 */
export async function enqueueBatchMockupsForDraft(params: {
  draftId: string;
  tenantId: string;
  mode?: "auto" | "manual";
  requestId?: string;
}) {
  const mode = params.mode ?? "auto";
  await ensureDefaultMockupLibraryPicksForDraft(params.draftId, params.tenantId);
  const context = await loadMockupGenerationContext(params.draftId, params.tenantId);
  const prepared = await prepareMockupGeneration(context);
  const draftDesigns = context.draft.draftDesigns;

  if (draftDesigns.length === 0) {
    throw new MockupGenerationError("No designs attached to draft", 400);
  }

  const jobs: BatchMockupJobResult[] = [];
  const failures: BatchMockupJobFailure[] = [];
  let reusedJobs = 0;
  let lastScopeKey = "";

  await Promise.all(
    draftDesigns.map(async (draftDesign) => {
      const designBaseKey = buildMockupGenerationKey(
        buildDesignGenerationConfiguration(context, prepared, draftDesign),
      );
      const designScopeKey = buildMockupGenerationScopeKey(
        designBaseKey,
        mode === "manual" && params.requestId
          ? { mode: "manual", requestId: params.requestId }
          : { mode: "auto" },
      );
      lastScopeKey = designScopeKey;
      const generationKey = buildMockupJobGenerationKey(
        designScopeKey,
        draftDesign.id,
        draftDesign.designId,
      );
      try {
        const claimed = await createOrReuseGenerationJob({
          generationKey,
          findExisting: async (key) => {
            const existing = await prisma.mockupJob.findUnique({
              where: { generationKey: key },
            });
            return existing ? toBatchResult(existing, draftDesign) : null;
          },
          create: () =>
            prepared.isCustom
              ? createCustomMockupJobForDraftDesign(context, prepared, draftDesign, generationKey)
              : createMockupJobForDraftDesign(context, prepared, draftDesign, generationKey),
        });
        jobs.push(claimed.job);
        if (claimed.reused) reusedJobs += 1;
      } catch (error) {
        failures.push({
          draftDesignId: draftDesign.id,
          designId: draftDesign.designId,
          designName: draftDesign.design.name,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),
  );

  // Clear mockupsStale in DB once batch jobs are enqueued/reused so Step 3 never double-fires
  if (jobs.length > 0 && failures.length === 0) {
    await prisma.wizardDraft
      .update({
        where: { id: params.draftId },
        data: { mockupsStale: false, mockupsStaleReason: null },
      })
      .catch(() => {});
  }

  const hydratedRows =
    jobs.length > 0
      ? await prisma.mockupJob.findMany({
          where: { id: { in: jobs.map((job) => job.jobId) } },
          include: { images: { orderBy: { sortOrder: "asc" } } },
        })
      : [];
  const hydratedById = new Map(hydratedRows.map((job) => [job.id, job]));
  const hydratedJobs = jobs.map((job) => {
    const hydrated = hydratedById.get(job.jobId);
    return hydrated
      ? {
          ...job,
          status: hydrated.status,
          totalImages: hydrated.totalImages,
          completedImages: hydrated.completedImages,
          failedImages: hydrated.failedImages,
          images: hydrated.images,
        }
      : job;
  });

  return {
    jobs: hydratedJobs,
    failures,
    reused: reusedJobs > 0,
    generationKey: lastScopeKey,
  };
}
