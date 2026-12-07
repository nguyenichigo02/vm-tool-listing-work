import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import {
  computeMaxColorsForSizes,
  evaluatePreflightGates,
} from "@/lib/auto-queue/preflight";
import {
  extractDarkPairBase,
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
  getTemplateWizardDefaults,
} from "@/lib/auto-queue/service";
import {
  DEFAULT_PRINT_DPI,
  DEFAULT_PRINT_HEIGHT,
  DEFAULT_PRINT_WIDTH,
  detectDesignFlow,
  getTopOffsetRatioForFlow,
  type ScaleMetadata,
  upscaleDesignToPrintSize,
} from "@/lib/auto-queue/upscale";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";

const enqueueSchema = z.object({
  storeId: z.string().min(1),
  mode: z.enum(["sync_unused_designs", "sheet_rows"]).default("sync_unused_designs"),
  limit: z.number().int().min(1).max(30).default(6),
  rows: z
    .array(
      z.object({
        sheetRowKey: z.string().min(1).max(80),
        designId: z.string().min(1),
        title: z.string().min(1).max(255).optional(),
        colors: z.array(z.string().min(1)).optional(),
        retailPriceUsd: z.number().positive().optional(),
        sheetNote: z.string().max(200).optional(),
      }),
    )
    .optional(),
});

export async function POST(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => null);
  const parsed = enqueueSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { storeId, mode, limit, rows } = parsed.data;
  const store = await prisma.store.findFirst({
    where: { id: storeId, tenantId: session.tenantId, deletedAt: null },
    select: { id: true, defaultPriceUsd: true },
  });
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const config = await getOrCreateAutoQueueConfig(session.tenantId, storeId);
  const [{ colors: storeColors, toneMap }, wizardDefaults] = await Promise.all([
    getStoreColorToneMap(storeId, session.tenantId, config.defaultTemplateId),
    getTemplateWizardDefaults(storeId, config.defaultTemplateId),
  ]);

  const defaultTemplate = wizardDefaults.template;
  const maxColors = wizardDefaults.maxColors;
  const defaultColorNames =
    wizardDefaults.templateColorNames.length > 0
      ? wizardDefaults.templateColorNames
      : storeColors.slice(0, maxColors).map((c) => c.name);
  const defaultPrice = wizardDefaults.basePriceUsd ?? (Number(store.defaultPriceUsd) || 32.99);

  // Detect dark-pair bases in store designs
  const allStoreDesigns = await prisma.design.findMany({
    where: { tenantId: session.tenantId, storeId, status: "ACTIVE", deletedAt: null },
    select: { id: true, name: true, dpi: true, width: true, height: true, storagePath: true },
    orderBy: { createdAt: "desc" },
    take: 2000,
  });

  const darkDesignByBase = new Map<string, string>();
  for (const d of allStoreDesigns) {
    const info = extractDarkPairBase(d.name);
    if (info.mode === "dark" && !darkDesignByBase.has(info.base)) {
      darkDesignByBase.set(info.base, d.id);
    }
  }

  const existingQueued = await prisma.autoQueueItem.findMany({
    where: { tenantId: session.tenantId, storeId },
    select: { designId: true, sheetRowKey: true },
  });
  const queuedDesignIds = new Set(existingQueued.map((x) => x.designId));
  const queuedRowKeys = new Set(existingQueued.map((x) => x.sheetRowKey));

  const candidates: Array<{
    sheetRowKey: string;
    design: {
      id: string;
      name: string;
      dpi: number | null;
      width: number;
      height: number;
      storagePath: string;
    };
    title: string;
    colors: string[];
    retailPriceUsd: number;
    sheetNote: string | null;
  }> = [];

  if (mode === "sheet_rows" && rows?.length) {
    const byId = new Map(allStoreDesigns.map((d) => [d.id, d]));
    for (const row of rows) {
      if (queuedRowKeys.has(row.sheetRowKey)) continue;
      const design = byId.get(row.designId);
      if (!design) continue;
      candidates.push({
        sheetRowKey: row.sheetRowKey,
        design,
        title: row.title ?? `${design.name} Unisex Graphic Tee`,
        colors: (row.colors?.length ? row.colors : defaultColorNames).slice(0, maxColors),
        retailPriceUsd: row.retailPriceUsd ?? defaultPrice,
        sheetNote: row.sheetNote?.trim() || null,
      });
    }
  } else {
    let seq = existingQueued.length + 1;
    for (const design of allStoreDesigns) {
      if (candidates.length >= limit) break;
      if (queuedDesignIds.has(design.id)) continue;
      const key = `DES-${new Date().getFullYear()}-${String(seq++).padStart(4, "0")}`;
      if (queuedRowKeys.has(key)) continue;
      candidates.push({
        sheetRowKey: key,
        design,
        title: `${design.name.replace(/^ver\s*(sang|toi)[_\-\s]+/i, "")} Unisex Graphic Tee`,
        colors: defaultColorNames,
        retailPriceUsd: defaultPrice,
        sheetNote: null,
      });
    }
  }

  const storage = getStorage();
  const created: Array<{ status: string }> = [];
  const ENQUEUE_CONCURRENCY = 4;
  let nextCandIdx = 0;

  const processCandidate = async (cand: (typeof candidates)[number]) => {
    const flowType = detectDesignFlow({
      width: cand.design.width,
      height: cand.design.height,
      sheetNote: cand.sheetNote,
    });

    let effectiveDpi = cand.design.dpi;
    let scaleMetadata: ScaleMetadata = {
      originalWidth: cand.design.width,
      originalHeight: cand.design.height,
      targetWidth: cand.design.width,
      targetHeight: cand.design.height,
      targetDpi: cand.design.dpi ?? DEFAULT_PRINT_DPI,
      engine: "none",
      summary: `ORIGINAL ${cand.design.width}x${cand.design.height}`,
    };

    // Ensure every design sent to Printify & mockup uses exact 4200x4800 @ 300 DPI canvas
    if (
      flowType === "AI_UPSCALE" ||
      cand.design.width !== DEFAULT_PRINT_WIDTH ||
      cand.design.height !== DEFAULT_PRINT_HEIGHT
    ) {
      try {
        const rawBuffer = await storage.getBuffer(cand.design.storagePath);
        const scaled = await upscaleDesignToPrintSize({
          inputBuffer: rawBuffer,
          targetWidth: DEFAULT_PRINT_WIDTH,
          targetHeight: DEFAULT_PRINT_HEIGHT,
          targetDpi: DEFAULT_PRINT_DPI,
          autoTrim: config.autoTrimWhitespace,
          topOffsetRatio: getTopOffsetRatioForFlow(flowType),
        });
        const scaledKey = `designs/upscaled/${cand.design.id}_${scaled.width}x${scaled.height}.png`;
        await storage.putBuffer(scaledKey, scaled.buffer, "image/png");
        await prisma.design.update({
          where: { id: cand.design.id },
          data: {
            storagePath: scaledKey,
            previewPath: scaledKey,
            width: scaled.width,
            height: scaled.height,
            dpi: scaled.dpi,
            fileSizeBytes: scaled.buffer.length,
          },
        });
        effectiveDpi = scaled.dpi;
        scaleMetadata = {
          originalWidth: cand.design.width,
          originalHeight: cand.design.height,
          targetWidth: scaled.width,
          targetHeight: scaled.height,
          targetDpi: scaled.dpi,
          engine: scaled.engine,
          scaledStoragePath: scaledKey,
          summary: `${cand.design.width}x${cand.design.height} -> ${scaled.width}x${scaled.height} (${scaled.dpi}DPI · ${scaled.engine})`,
        };
      } catch (err) {
        console.warn("[AutoQueue] Local upscale skipped (file unavailable):", err);
      }
    }

    const pairInfo = extractDarkPairBase(cand.design.name);
    const matchedDarkDesignId =
      pairInfo.mode === "light" ? (darkDesignByBase.get(pairInfo.base) ?? null) : null;
    const hasDarkPair = Boolean(matchedDarkDesignId);
    const preflight = evaluatePreflightGates({
      title: cand.title,
      dpi: effectiveDpi,
      minDpi: config.minDpi,
      selectedColors: cand.colors,
      colorToneMap: toneMap,
      hasDarkPair,
      trademarkBlacklist: config.trademarkBlacklist,
      retailPriceUsd: cand.retailPriceUsd,
      costPriceUsd: wizardDefaults.estimatedCostUsd,
      minMarginUsd: Number(config.minMarginUsd),
      autoTrimmed: config.autoTrimWhitespace,
      blockPrintifyMockups: config.blockPrintifyMockups,
    });

    const item = await prisma.autoQueueItem.create({
      data: {
        tenantId: session.tenantId,
        storeId,
        designId: cand.design.id,
        darkDesignId: matchedDarkDesignId,
        templateId: defaultTemplate?.id ?? null,
        sheetRowKey: cand.sheetRowKey,
        status: preflight.status,
        title: cand.title,
        descriptionHtml: formatDescriptionHtml(
          `<p>Original <strong>${cand.design.name}</strong> graphic artwork printed on soft unisex cotton tee.</p>`,
        ),
        tags: wizardDefaults.defaultTags,
        collections: wizardDefaults.defaultCollections,
        selectedColors: cand.colors,
        retailPriceUsd: cand.retailPriceUsd,
        costPriceUsd: wizardDefaults.estimatedCostUsd,
        autoTrimmed: config.autoTrimWhitespace,
        blockPrintifyMockups: config.blockPrintifyMockups,
        flowType,
        sheetNote: cand.sheetNote,
        scaleMetadata: scaleMetadata as unknown as object,
        gates: preflight.gates as unknown as object,
        issueType: preflight.issueType,
        flaggedKeyword: preflight.flaggedKeyword,
        issueMessage: preflight.issueMessage,
        createdBy: session.id,
      },
    });
    created.push(item);
  };

  const runEnqueueWorker = async () => {
    while (nextCandIdx < candidates.length) {
      const cand = candidates[nextCandIdx++];
      await processCandidate(cand);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(ENQUEUE_CONCURRENCY, candidates.length) }, () =>
      runEnqueueWorker(),
    ),
  );

  await prisma.autoQueueConfig.update({
    where: { id: config.id },
    data: { lastSyncedAt: new Date() },
  });

  return NextResponse.json({
    enqueuedCount: created.length,
    readyCount: created.filter((c) => c.status === "READY_DRAFT").length,
    flaggedCount: created.filter((c) => c.status === "FLAGGED").length,
    blockedCount: created.filter((c) => c.status === "BLOCKED").length,
  });
}
