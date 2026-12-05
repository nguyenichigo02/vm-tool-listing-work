import { NextResponse } from "next/server";
import sharp from "sharp";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import { resolveAutoQueueCredentials } from "@/lib/auto-queue/credentials";
import {
  buildTshirtTitle,
  fetchLarkPendingRows,
  fetchTrelloCardImageAttachments,
  parseExcludedColorsFromNote,
  parseTrelloShortLink,
} from "@/lib/auto-queue/lark-trello";
import {
  computeMaxColorsForSizes,
  evaluatePreflightGates,
} from "@/lib/auto-queue/preflight";
import {
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
} from "@/lib/auto-queue/service";
import {
  DEFAULT_PRINT_DPI,
  DEFAULT_PRINT_HEIGHT,
  DEFAULT_PRINT_WIDTH,
  detectDesignFlow,
  type ScaleMetadata,
  upscaleDesignToPrintSize,
} from "@/lib/auto-queue/upscale";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";

const syncLarkSchema = z.object({
  storeId: z.string().min(1),
  limit: z.number().int().min(1).max(50).default(20),
});

export async function POST(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => null);
  const parsed = syncLarkSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const creds = await resolveAutoQueueCredentials(session.tenantId);
  const appId = creds.larkAppId;
  const appSecret = creds.larkAppSecret;
  if (!appId || !appSecret) {
    return NextResponse.json(
      {
        error:
          'Chưa cấu hình Lark App ID / App Secret. Vui lòng bấm nút "Cấu hình Lark / Trello" trên trang này để nhập.',
      },
      { status: 400 },
    );
  }

  const trelloKey = creds.trelloApiKey;
  const trelloToken = creds.trelloToken;

  const { storeId, limit } = parsed.data;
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

  if (!config.larkWikiToken || !config.larkTableId) {
    return NextResponse.json(
      { error: "Vui lòng cấu hình Lark Wiki Token và Table ID (VD: tblF3JYgvfbvzQQW) cho store này." },
      { status: 400 },
    );
  }

  const defaultTemplate = config.defaultTemplateId
    ? await prisma.storeMockupTemplate.findFirst({
        where: { id: config.defaultTemplateId, storeId },
        select: { id: true, enabledSizes: true },
      })
    : await prisma.storeMockupTemplate.findFirst({
        where: { storeId },
        orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
        select: { id: true, enabledSizes: true },
      });

  const maxColors = computeMaxColorsForSizes(defaultTemplate?.enabledSizes.length || 8);
  const defaultColorNames = storeColors.slice(0, Math.min(8, maxColors)).map((c) => c.name);
  const defaultPrice = Math.max(24.99, Number(store.defaultPriceUsd) || 32.99);

  let pendingRows;
  try {
    pendingRows = await fetchLarkPendingRows({
      wikiToken: config.larkWikiToken,
      tableId: config.larkTableId,
      appId,
      appSecret,
      limit,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Không đọc được bảng Lark Base" },
      { status: 502 },
    );
  }

  const storage = getStorage();
  let importedCount = 0;
  let skippedCount = 0;
  let replacedCount = 0;
  const errors: string[] = [];

  // Clean up items imported by the old logic (wrong image / upscaled legacy / non-T-shirt rows)
  // that are not approved yet, so they get re-imported with the transparent PNG.
  const legacyItems = await prisma.autoQueueItem.findMany({
    where: {
      tenantId: session.tenantId,
      storeId,
      status: { not: "APPROVED" },
      larkRecordId: { not: null },
      OR: [
        { title: { endsWith: "Unisex Graphic Tee" } },
        { design: { storagePath: { startsWith: "designs/lark/" } } },
        { design: { previewPath: { startsWith: "designs/lark/" } } },
      ],
    },
    select: { id: true, designId: true },
  });
  if (legacyItems.length > 0) {
    await prisma.autoQueueItem.deleteMany({
      where: { id: { in: legacyItems.map((i) => i.id) } },
    });
    await prisma.design.updateMany({
      where: {
        id: { in: [...new Set(legacyItems.map((i) => i.designId))] },
        OR: [
          { storagePath: { startsWith: "designs/lark/" } },
          { previewPath: { startsWith: "designs/lark/" } },
        ],
        autoQueueItems: { none: {} },
      },
      data: { status: "DELETED", deletedAt: new Date() },
    });
    replacedCount += legacyItems.length;
  }

  for (const row of pendingRows) {
    const sheetRowKey = `LARK-${row.recordId}`;
    const exists = await prisma.autoQueueItem.findUnique({
      where: {
        tenantId_storeId_sheetRowKey: {
          tenantId: session.tenantId,
          storeId,
          sheetRowKey,
        },
      },
      select: {
        id: true,
        status: true,
        title: true,
        design: { select: { id: true, storagePath: true, previewPath: true } },
      },
    });
    if (exists) {
      const isLegacyImport =
        exists.status !== "APPROVED" &&
        (exists.title.endsWith("Unisex Graphic Tee") ||
          exists.design.storagePath.startsWith("designs/lark/") ||
          Boolean(exists.design.previewPath?.startsWith("designs/lark/")));
      if (!isLegacyImport) {
        skippedCount++;
        continue;
      }
      await prisma.autoQueueItem.delete({ where: { id: exists.id } });
      await prisma.design.update({
        where: { id: exists.design.id },
        data: { status: "DELETED", deletedAt: new Date() },
      });
      replacedCount++;
    }

    // Try matching existing design by name, or download from Trello attachment
    let design = await prisma.design.findFirst({
      where: {
        tenantId: session.tenantId,
        storeId,
        name: { equals: row.ideaTitle, mode: "insensitive" },
        status: "ACTIVE",
        deletedAt: null,
        AND: [
          { NOT: { storagePath: { startsWith: "designs/lark/" } } },
          { NOT: { previewPath: { startsWith: "designs/lark/" } } },
        ],
      },
      select: { id: true, name: true, width: true, height: true, dpi: true, storagePath: true },
    });

    let hasDarkPair = false;
    const shortLink = parseTrelloShortLink(row.linkDesign);

    if (!design && shortLink && trelloKey && trelloToken) {
      try {
        const attachments = await fetchTrelloCardImageAttachments({
          shortLink,
          apiKey: trelloKey,
          token: trelloToken,
          ideaTitle: row.ideaTitle,
        });
        if (attachments.length === 0) {
          errors.push(`${row.ideaTitle}: Trello card ${shortLink} chưa có file PNG tách nền (nền trong suốt)`);
          continue;
        }
        hasDarkPair = attachments.some((att) => att.isDark);
        const primary = attachments[0];
        const meta = await sharp(primary.buffer).metadata();
        const width = meta.width || 1000;
        const height = meta.height || 1200;
        const dpi = meta.density || 150;

        const designKey = `designs/lark-png/${row.recordId}_${Date.now()}.png`;
        await storage.putBuffer(designKey, primary.buffer, primary.mimeType);

        design = await prisma.design.create({
          data: {
            tenantId: session.tenantId,
            storeId,
            ownerUserId: session.id,
            name: row.ideaTitle,
            originalFilename: primary.name,
            storagePath: designKey,
            previewPath: designKey,
            width,
            height,
            dpi,
            fileSizeBytes: primary.buffer.length,
            mimeType: primary.mimeType,
          },
          select: { id: true, name: true, width: true, height: true, dpi: true, storagePath: true },
        });
      } catch (err) {
        errors.push(`${row.ideaTitle}: ${err instanceof Error ? err.message : "Lỗi tải Trello"}`);
        continue;
      }
    }

    if (!design) {
      errors.push(
        `${row.ideaTitle}: Chưa có file trong Designs và thiếu TRELLO_API_KEY/TRELLO_TOKEN để tự tải từ Trello`,
      );
      continue;
    }

    const combinedNote = [row.note, row.storeTitleNote].filter(Boolean).join(" | ") || null;
    const flowType = detectDesignFlow({
      width: design.width,
      height: design.height,
      sheetNote: combinedNote,
    });

    let effectiveDpi = design.dpi;
    let scaleMetadata: ScaleMetadata = {
      originalWidth: design.width,
      originalHeight: design.height,
      targetWidth: design.width,
      targetHeight: design.height,
      targetDpi: design.dpi ?? DEFAULT_PRINT_DPI,
      engine: "none",
      summary: `ORIGINAL ${design.width}x${design.height}`,
    };

    if (flowType === "AI_UPSCALE") {
      try {
        const rawBuf = await storage.getBuffer(design.storagePath);
        const scaled = await upscaleDesignToPrintSize({
          inputBuffer: rawBuf,
          targetWidth: DEFAULT_PRINT_WIDTH,
          targetHeight: DEFAULT_PRINT_HEIGHT,
          targetDpi: DEFAULT_PRINT_DPI,
          autoTrim: config.autoTrimWhitespace,
        });
        const scaledKey = `designs/upscaled/${design.id}_${scaled.width}x${scaled.height}.png`;
        await storage.putBuffer(scaledKey, scaled.buffer, "image/png");
        await prisma.design.update({
          where: { id: design.id },
          data: {
            storagePath: scaledKey,
            width: scaled.width,
            height: scaled.height,
            dpi: scaled.dpi,
            fileSizeBytes: scaled.buffer.length,
          },
        });
        effectiveDpi = scaled.dpi;
        scaleMetadata = {
          originalWidth: design.width,
          originalHeight: design.height,
          targetWidth: scaled.width,
          targetHeight: scaled.height,
          targetDpi: scaled.dpi,
          engine: scaled.engine,
          scaledStoragePath: scaledKey,
          summary: `${design.width}x${design.height} -> ${scaled.width}x${scaled.height} (${scaled.dpi}DPI · ${scaled.engine})`,
        };
      } catch (err) {
        console.warn("[LarkSync] Upscale fallback warning:", err);
      }
    }

    // Apply negative color rules like "no Black" from Lark columns
    const excluded = parseExcludedColorsFromNote(row.note, row.storeTitleNote);
    const filteredColors =
      excluded.length > 0
        ? defaultColorNames.filter((c) => !excluded.includes(c.toLowerCase()))
        : defaultColorNames;
    const selectedColors = filteredColors.length > 0 ? filteredColors : defaultColorNames.slice(0, 1);

    const title = buildTshirtTitle(row.ideaTitle);
    const preflight = evaluatePreflightGates({
      title,
      dpi: effectiveDpi,
      minDpi: config.minDpi,
      selectedColors,
      colorToneMap: toneMap,
      hasDarkPair,
      trademarkBlacklist: config.trademarkBlacklist,
      retailPriceUsd: defaultPrice,
      costPriceUsd: 9.04,
      minMarginUsd: Number(config.minMarginUsd),
      autoTrimmed: config.autoTrimWhitespace,
      blockPrintifyMockups: config.blockPrintifyMockups,
    });

    await prisma.autoQueueItem.create({
      data: {
        tenantId: session.tenantId,
        storeId,
        designId: design.id,
        templateId: defaultTemplate?.id ?? null,
        sheetRowKey,
        larkRecordId: row.recordId,
        trelloCardUrl: row.linkDesign,
        status: preflight.status,
        title,
        descriptionHtml: formatDescriptionHtml(
          `<p>Original <strong>${row.ideaTitle}</strong> graphic artwork printed on soft unisex cotton tee.</p>`,
        ),
        tags: ["T-shirts", "DTG", "Unisex", "Cotton"],
        collections: row.collection ? [row.collection] : ["New Arrivals"],
        selectedColors,
        retailPriceUsd: defaultPrice,
        costPriceUsd: 9.04,
        autoTrimmed: config.autoTrimWhitespace,
        blockPrintifyMockups: config.blockPrintifyMockups,
        flowType,
        sheetNote: combinedNote,
        scaleMetadata: scaleMetadata as unknown as object,
        gates: preflight.gates as unknown as object,
        issueType: preflight.issueType,
        flaggedKeyword: preflight.flaggedKeyword,
        issueMessage: preflight.issueMessage,
        createdBy: session.id,
      },
    });
    importedCount++;
  }

  await prisma.autoQueueConfig.update({
    where: { id: config.id },
    data: { lastSyncedAt: new Date() },
  });

  return NextResponse.json({
    foundPending: pendingRows.length,
    importedCount,
    skippedCount,
    replacedCount,
    errors,
  });
}
