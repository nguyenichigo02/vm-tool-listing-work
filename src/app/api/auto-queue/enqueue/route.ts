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
} from "@/lib/auto-queue/service";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";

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

  const [config, { colors: storeColors, toneMap }] = await Promise.all([
    getOrCreateAutoQueueConfig(session.tenantId, storeId),
    getStoreColorToneMap(storeId),
  ]);

  const defaultTemplate = config.defaultTemplateId
    ? await prisma.storeMockupTemplate.findFirst({
        where: { id: config.defaultTemplateId, storeId },
        select: { id: true, name: true, selectedSizes: true },
      })
    : await prisma.storeMockupTemplate.findFirst({
        where: { storeId },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        select: { id: true, name: true, selectedSizes: true },
      });

  const maxColors = computeMaxColorsForSizes(defaultTemplate?.selectedSizes.length || 8);
  const defaultColorNames = storeColors.slice(0, Math.min(8, maxColors)).map((c) => c.name);
  const defaultPrice = Math.max(24.99, Number(store.defaultPriceUsd) || 32.99);

  // Detect dark-pair bases in store designs
  const allStoreDesigns = await prisma.design.findMany({
    where: { tenantId: session.tenantId, storeId, status: "ACTIVE", deletedAt: null },
    select: { id: true, name: true, dpi: true },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  const darkBases = new Set<string>();
  for (const d of allStoreDesigns) {
    const info = extractDarkPairBase(d.name);
    if (info.mode === "dark") darkBases.add(info.base);
  }

  const existingQueued = await prisma.autoQueueItem.findMany({
    where: { tenantId: session.tenantId, storeId },
    select: { designId: true, sheetRowKey: true },
  });
  const queuedDesignIds = new Set(existingQueued.map((x) => x.designId));
  const queuedRowKeys = new Set(existingQueued.map((x) => x.sheetRowKey));

  const candidates: Array<{
    sheetRowKey: string;
    design: { id: string; name: string; dpi: number | null };
    title: string;
    colors: string[];
    retailPriceUsd: number;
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
      });
    }
  }

  const created = [];
  for (const cand of candidates) {
    const pairInfo = extractDarkPairBase(cand.design.name);
    const hasDarkPair = pairInfo.mode === "light" && darkBases.has(pairInfo.base);
    const preflight = evaluatePreflightGates({
      title: cand.title,
      dpi: cand.design.dpi,
      minDpi: config.minDpi,
      selectedColors: cand.colors,
      colorToneMap: toneMap,
      hasDarkPair,
      trademarkBlacklist: config.trademarkBlacklist,
      retailPriceUsd: cand.retailPriceUsd,
      costPriceUsd: 9.04,
      minMarginUsd: Number(config.minMarginUsd),
      autoTrimmed: config.autoTrimWhitespace,
      blockPrintifyMockups: config.blockPrintifyMockups,
    });

    const item = await prisma.autoQueueItem.create({
      data: {
        tenantId: session.tenantId,
        storeId,
        designId: cand.design.id,
        templateId: defaultTemplate?.id ?? null,
        sheetRowKey: cand.sheetRowKey,
        status: preflight.status,
        title: cand.title,
        descriptionHtml: formatDescriptionHtml(
          `<p>Original <strong>${cand.design.name}</strong> graphic artwork printed on soft unisex cotton tee.</p>`,
        ),
        tags: ["T-shirts", "DTG", "Unisex", "Cotton"],
        collections: ["New Arrivals"],
        selectedColors: cand.colors,
        retailPriceUsd: cand.retailPriceUsd,
        costPriceUsd: 9.04,
        autoTrimmed: config.autoTrimWhitespace,
        blockPrintifyMockups: config.blockPrintifyMockups,
        gates: preflight.gates as unknown as object,
        issueType: preflight.issueType,
        flaggedKeyword: preflight.flaggedKeyword,
        issueMessage: preflight.issueMessage,
        createdBy: session.id,
      },
    });
    created.push(item);
  }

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
