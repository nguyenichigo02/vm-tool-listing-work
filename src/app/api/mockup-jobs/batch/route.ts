import { NextResponse } from "next/server";
import { validateSession } from "@/lib/auth/session";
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
import { getDraftAccessState } from "@/lib/wizard/state";

export async function POST(request: Request) {
  const session = await validateSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await request.json();
  const { draftId, mode = "auto", requestId } = body;
  if (!draftId) return NextResponse.json({ error: "Missing draftId" }, { status: 400 });
  if (mode !== "auto" && mode !== "manual") {
    return NextResponse.json({ error: "Invalid generation mode" }, { status: 400 });
  }
  if (
    mode === "manual" &&
    (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId))
  ) {
    return NextResponse.json(
      { error: "Manual generation requires a valid requestId" },
      { status: 400 },
    );
  }

  try {
    const access = await getDraftAccessState(draftId, session.tenantId);
    if (!access) return NextResponse.json({ error: "Draft not found" }, { status: 404 });
    if (!access.canGenerateMockups) {
      return NextResponse.json(
        {
          error: "Wizard đã khóa; không thể tạo lại mockup ngoài Step 5",
          code: "WIZARD_LOCKED",
          state: access.state,
        },
        { status: 409 },
      );
    }
    const context = await loadMockupGenerationContext(draftId, session.tenantId);
    const prepared = await prepareMockupGeneration(context);
    const draftDesigns = context.draft.draftDesigns;

    if (draftDesigns.length === 0) {
      throw new MockupGenerationError("No designs attached to draft", 400);
    }

    const baseGenerationKey = buildMockupGenerationKey(
      buildGenerationConfiguration(context, prepared),
    );
    const generationScopeKey = buildMockupGenerationScopeKey(
      baseGenerationKey,
      mode === "manual" ? { mode, requestId } : { mode },
    );
    const jobs: BatchMockupJobResult[] = [];
    const failures: BatchMockupJobFailure[] = [];
    let reusedJobs = 0;

    for (const draftDesign of draftDesigns) {
      const generationKey = buildMockupJobGenerationKey(
        generationScopeKey,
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

    return NextResponse.json({
      jobs: hydratedJobs,
      failures,
      reused: reusedJobs > 0,
      generationKey: generationScopeKey,
    });
  } catch (error) {
    if (error instanceof MockupGenerationError) {
      return NextResponse.json(
        { error: error.message, code: error.code, ...error.details },
        { status: error.status },
      );
    }
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Batch mockup generation failed:", error);
    return NextResponse.json(
      {
        error: `Không tạo được mockup: ${message}`,
        code: "MOCKUP_GENERATION_FAILED",
      },
      { status: 502 },
    );
  }
}

function buildGenerationConfiguration(
  context: MockupGenerationContext,
  prepared: PreparedMockupGeneration,
) {
  const { draft } = context;
  return {
    draftId: draft.id,
    templateId: prepared.template.id,
    templateSource: prepared.template.defaultMockupSource,
    enabledVariantIds: prepared.enabledVariantIds,
    enabledColorIds: draft.enabledColorIds,
    enabledSizes: draft.enabledSizes,
    enabledSizesByColor: draft.enabledSizesByColor,
    placement: prepared.placementSnapshot,
    designs: draft.draftDesigns.map((entry) => ({
      draftDesignId: entry.id,
      designId: entry.designId,
      enabledColorIds: entry.enabledColorIds,
      designUpdatedAt: entry.design.updatedAt,
      storagePath: entry.design.storagePath,
    })),
    pairs: draft.designPairs.map((pair) => ({
      ...pair,
      enabledColorIds: pair.enabledColorIds,
    })),
    picks: draft.mockupLibraryPicks,
    draftMockups: draft.draftMockupItems,
    colors: prepared.effectiveStoreColors.map((color) => ({
      id: color.id,
      name: color.name,
      hex: color.hex,
      colorGroup: color.colorGroup,
    })),
    globalColorGroups: Array.from(prepared.globalColorGroupOverrides.entries()),
    variantColors: Array.from(prepared.variantColorLookup.entries()),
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
