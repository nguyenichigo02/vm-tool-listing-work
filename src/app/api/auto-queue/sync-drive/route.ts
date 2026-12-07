import { NextResponse } from "next/server";
import { z } from "zod";
import { parseAIError } from "@/lib/ai/errors";
import { getAiProvider } from "@/lib/ai/factory";
import { requireFeature } from "@/lib/auth/guards";
import { generateQueueItemSeo } from "@/lib/auto-queue/ai-seo";
import {
  downloadDriveImage,
  type DriveFolderImageEntry,
  extractDriveFolderId,
  listDriveFolderImages,
} from "@/lib/auto-queue/google-drive";
import { buildTshirtTitle } from "@/lib/auto-queue/lark-trello";
import {
  evaluatePreflightGates,
  filterDarkColors,
  filterLightColors,
} from "@/lib/auto-queue/preflight";
import {
  extractDarkPairBase,
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
  getTemplateWizardDefaults,
} from "@/lib/auto-queue/service";
import {
  AI_TOP_OFFSET_RATIO,
  DEFAULT_PRINT_DPI,
  DEFAULT_PRINT_HEIGHT,
  DEFAULT_PRINT_WIDTH,
  type ScaleMetadata,
  upscaleDesignToPrintSize,
} from "@/lib/auto-queue/upscale";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";
import { getStorage } from "@/lib/storage/local-disk";

const syncDriveSchema = z.object({
  storeId: z.string().min(1),
  folderUrl: z.string().trim().max(500).optional(),
  limit: z.number().int().min(1).max(100).default(30),
  generateAiSeo: z.boolean().default(true),
});

interface DriveDesignGroup {
  baseKey: string;
  displayName: string;
  lightFile: DriveFolderImageEntry | null;
  darkFile: DriveFolderImageEntry | null;
  neutralFile: DriveFolderImageEntry | null;
}

function groupDriveImages(files: DriveFolderImageEntry[]): DriveDesignGroup[] {
  const byKey = new Map<string, DriveDesignGroup>();
  const order: DriveDesignGroup[] = [];

  for (const file of files) {
    const parsed = extractDarkPairBase(file.name);
    const key = parsed.base || file.id;
    let group = byKey.get(key);
    if (!group) {
      group = {
        baseKey: key,
        displayName: parsed.displayName || file.name.replace(/\.[^.]+$/, ""),
        lightFile: null,
        darkFile: null,
        neutralFile: null,
      };
      byKey.set(key, group);
      order.push(group);
    }

    if (parsed.mode === "light") {
      if (!group.lightFile) {
        group.lightFile = file;
        if (parsed.displayName) group.displayName = parsed.displayName;
      }
    } else if (parsed.mode === "dark") {
      if (!group.darkFile) {
        group.darkFile = file;
        if (!group.lightFile && parsed.displayName) group.displayName = parsed.displayName;
      }
    } else if (!group.neutralFile) {
      group.neutralFile = file;
    }
  }

  return order;
}

export async function POST(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => null);
  const parsed = syncDriveSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { storeId, folderUrl, limit, generateAiSeo } = parsed.data;
  const store = await prisma.store.findFirst({
    where: { id: storeId, tenantId: session.tenantId, deletedAt: null },
    select: { id: true, defaultPriceUsd: true },
  });
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const config = await getOrCreateAutoQueueConfig(session.tenantId, storeId);
  const rawFolderInput = folderUrl || config.sheetUrl || "";
  const folderId = extractDriveFolderId(rawFolderInput);
  if (!folderId) {
    return NextResponse.json(
      {
        error:
          "Chưa cấu hình link thư mục Google Drive cho luồng Design AI. Vui lòng dán link thư mục Drive vào ô cấu hình rồi thử lại.",
      },
      { status: 400 },
    );
  }

  const canonicalUrl = `https://drive.google.com/drive/folders/${folderId}`;
  if (config.sheetUrl !== canonicalUrl) {
    await prisma.autoQueueConfig.update({
      where: { id: config.id },
      data: { sheetUrl: canonicalUrl },
    });
  }

  const listed = await listDriveFolderImages(folderId);
  if (listed.isPrivate) {
    return NextResponse.json(
      {
        error:
          "Thư mục Google Drive đang ở chế độ riêng tư. Vui lòng bật chia sẻ 'Bất kỳ ai có đường liên kết — Người xem' (Anyone with the link) rồi thử lại.",
      },
      { status: 400 },
    );
  }

  const groups = groupDriveImages(listed.files).slice(0, limit);
  if (groups.length === 0) {
    return NextResponse.json({
      totalFiles: listed.files.length,
      totalGroups: 0,
      importedCount: 0,
      skippedCount: 0,
      errors: [],
    });
  }

  const [{ colors: storeColors, toneMap }, wizardDefaults] = await Promise.all([
    getStoreColorToneMap(storeId, session.tenantId, config.defaultTemplateId),
    getTemplateWizardDefaults(storeId, config.defaultTemplateId),
  ]);

  const defaultTemplate = wizardDefaults.template;
  const templateDefaultTags = wizardDefaults.defaultTags;
  const templateDefaultCollections = wizardDefaults.defaultCollections;
  const productTypeForAi = defaultTemplate?.blueprintTitle || defaultTemplate?.name || "Unisex T-Shirt";
  const aiProviderInfo = generateAiSeo
    ? await getAiProvider(session.tenantId).catch(() => null)
    : null;

  const maxColors = wizardDefaults.maxColors;
  const defaultColorNames =
    wizardDefaults.templateColorNames.length > 0
      ? wizardDefaults.templateColorNames
      : storeColors.slice(0, maxColors).map((c) => c.name);
  const allStoreColorNames = storeColors.map((c) => c.name);
  const defaultPrice = wizardDefaults.basePriceUsd ?? (Number(store.defaultPriceUsd) || 32.99);

  const storage = getStorage();
  let importedCount = 0;
  let skippedCount = 0;
  const errors: string[] = [];

  const processGroup = async (group: DriveDesignGroup) => {
    const primaryFile = group.lightFile ?? group.neutralFile ?? group.darkFile;
    if (!primaryFile) return;

    const hasPairedDark = Boolean(group.lightFile && group.darkFile);
    const isDarkOnly = Boolean(!group.lightFile && !group.neutralFile && group.darkFile);
    const isLightOnly = Boolean(group.lightFile && !group.darkFile);
    const darkFile = hasPairedDark ? group.darkFile : null;

    const sheetRowKey = `DRIVE-${primaryFile.id}`;
    const existing = await prisma.autoQueueItem.findUnique({
      where: {
        tenantId_storeId_sheetRowKey: {
          tenantId: session.tenantId,
          storeId,
          sheetRowKey,
        },
      },
      select: { id: true },
    });
    if (existing) {
      skippedCount++;
      return;
    }

    // Download primary (and paired dark if present) concurrently
    const [primaryDl, darkDl] = await Promise.all([
      downloadDriveImage(primaryFile.id, primaryFile.name),
      darkFile ? downloadDriveImage(darkFile.id, darkFile.name) : Promise.resolve(null),
    ]);

    if (primaryDl.isPrivate || !primaryDl.image) {
      errors.push(
        `${group.displayName}: ${
          primaryDl.isPrivate
            ? "File Google Drive chưa mở quyền xem công khai"
            : "Không tải được ảnh từ Google Drive"
        }`,
      );
      return;
    }

    const primaryImg = primaryDl.image;
    const darkImg = darkDl && !darkDl.isPrivate ? darkDl.image : null;

    // Convert AI design(s) to 4200x4800 @ 300 DPI transparent PNG, auto-trimmed, flush to top edge (top = 0)
    const [primaryScaled, darkScaled] = await Promise.all([
      upscaleDesignToPrintSize({
        inputBuffer: primaryImg.buffer,
        targetWidth: DEFAULT_PRINT_WIDTH,
        targetHeight: DEFAULT_PRINT_HEIGHT,
        targetDpi: DEFAULT_PRINT_DPI,
        autoTrim: config.autoTrimWhitespace,
        topOffsetRatio: AI_TOP_OFFSET_RATIO,
      }),
      darkImg
        ? upscaleDesignToPrintSize({
            inputBuffer: darkImg.buffer,
            targetWidth: DEFAULT_PRINT_WIDTH,
            targetHeight: DEFAULT_PRINT_HEIGHT,
            targetDpi: DEFAULT_PRINT_DPI,
            autoTrim: config.autoTrimWhitespace,
            topOffsetRatio: AI_TOP_OFFSET_RATIO,
          })
        : Promise.resolve(null),
    ]);

    const ts = Date.now();
    const primaryKey = `designs/drive-ai/${primaryFile.id}_${primaryScaled.width}x${primaryScaled.height}_${ts}.png`;
    await storage.putBuffer(primaryKey, primaryScaled.buffer, "image/png");

    const primaryDesignName = hasPairedDark || isLightOnly
      ? `${group.displayName}_ver sang`
      : isDarkOnly
        ? `${group.displayName}_ver toi`
        : group.displayName;

    const primaryDesign = await prisma.design.create({
      data: {
        tenantId: session.tenantId,
        storeId,
        ownerUserId: session.id,
        name: primaryDesignName,
        originalFilename: primaryImg.name,
        storagePath: primaryKey,
        previewPath: primaryKey,
        width: primaryScaled.width,
        height: primaryScaled.height,
        dpi: primaryScaled.dpi,
        fileSizeBytes: primaryScaled.buffer.length,
        mimeType: "image/png",
      },
      select: { id: true, name: true, storagePath: true },
    });

    let darkDesignId: string | null = null;
    if (darkImg && darkScaled && darkFile) {
      const darkKey = `designs/drive-ai/${darkFile.id}_dark_${darkScaled.width}x${darkScaled.height}_${ts}.png`;
      await storage.putBuffer(darkKey, darkScaled.buffer, "image/png");
      const darkDesign = await prisma.design.create({
        data: {
          tenantId: session.tenantId,
          storeId,
          ownerUserId: session.id,
          name: `${group.displayName}_ver toi`,
          originalFilename: darkImg.name,
          storagePath: darkKey,
          previewPath: darkKey,
          width: darkScaled.width,
          height: darkScaled.height,
          dpi: darkScaled.dpi,
          fileSizeBytes: darkScaled.buffer.length,
          mimeType: "image/png",
        },
        select: { id: true },
      });
      darkDesignId = darkDesign.id;
    }

    // Choose garment colors matching available artwork tone(s)
    let selectedColors = defaultColorNames;
    if (darkDesignId) {
      selectedColors = defaultColorNames;
    } else if (isDarkOnly) {
      selectedColors = filterDarkColors(defaultColorNames, toneMap, allStoreColorNames).slice(
        0,
        maxColors,
      );
    } else if (isLightOnly) {
      selectedColors = filterLightColors(defaultColorNames, toneMap, allStoreColorNames).slice(
        0,
        maxColors,
      );
    }

    const title = buildTshirtTitle(group.displayName);
    let descriptionHtml = formatDescriptionHtml(
      `<p>Original <strong>${group.displayName}</strong> graphic artwork printed on soft unisex cotton tee.</p>`,
    );
    let altText = "";
    let aiGenerated = false;

    if (aiProviderInfo) {
      try {
        const seo = await generateQueueItemSeo({
          tenantId: session.tenantId,
          generator: aiProviderInfo.generator,
          aiConfig: aiProviderInfo.config,
          designName: group.displayName,
          designImagePath: primaryDesign.storagePath,
          designImageBuffer: primaryImg.buffer,
          productType: productTypeForAi,
          selectedColors,
          existingCollections: templateDefaultCollections,
          fallbackDescriptionHtml: descriptionHtml,
          fallbackTags: templateDefaultTags,
          fallbackAltText: "",
        });
        descriptionHtml = seo.descriptionHtml;
        altText = seo.altText;
        aiGenerated = true;
      } catch (aiErr) {
        const parsedAiErr = parseAIError(aiErr);
        errors.push(`${group.displayName} (AI SEO): ${parsedAiErr.userMessage}`);
      }
    }

    const scaleMetadata: ScaleMetadata = {
      originalWidth: primaryImg.width,
      originalHeight: primaryImg.height,
      targetWidth: primaryScaled.width,
      targetHeight: primaryScaled.height,
      targetDpi: primaryScaled.dpi,
      engine: primaryScaled.engine,
      scaledStoragePath: primaryKey,
      summary: `${primaryImg.width}×${primaryImg.height} → ${primaryScaled.width}×${primaryScaled.height} (${primaryScaled.dpi}DPI · sát lề trên · ${primaryScaled.engine})`,
    };

    const preflight = evaluatePreflightGates({
      title,
      dpi: primaryScaled.dpi,
      minDpi: config.minDpi,
      selectedColors,
      colorToneMap: toneMap,
      hasDarkPair: Boolean(darkDesignId),
      isDarkOnly,
      trademarkBlacklist: config.trademarkBlacklist,
      retailPriceUsd: defaultPrice,
      costPriceUsd: wizardDefaults.estimatedCostUsd,
      minMarginUsd: Number(config.minMarginUsd),
      autoTrimmed: config.autoTrimWhitespace,
      blockPrintifyMockups: config.blockPrintifyMockups,
    });

    await prisma.autoQueueItem.create({
      data: {
        tenantId: session.tenantId,
        storeId,
        designId: primaryDesign.id,
        darkDesignId,
        templateId: defaultTemplate?.id ?? null,
        sheetRowKey,
        trelloCardUrl: primaryFile.url,
        status: preflight.status,
        title,
        descriptionHtml,
        tags: [...templateDefaultTags],
        collections: [...templateDefaultCollections],
        altText,
        aiGenerated,
        selectedColors,
        retailPriceUsd: defaultPrice,
        costPriceUsd: wizardDefaults.estimatedCostUsd,
        autoTrimmed: config.autoTrimWhitespace,
        blockPrintifyMockups: config.blockPrintifyMockups,
        flowType: "AI_UPSCALE",
        sheetNote: "AI Drive · 4200×4800 sát lề trên",
        scaleMetadata: scaleMetadata as unknown as object,
        gates: preflight.gates as unknown as object,
        issueType: preflight.issueType,
        flaggedKeyword: preflight.flaggedKeyword,
        issueMessage: preflight.issueMessage,
        createdBy: session.id,
      },
    });
    importedCount++;
  };

  const CONCURRENCY = 4;
  let nextIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, groups.length) }, async () => {
      while (nextIdx < groups.length) {
        const current = groups[nextIdx++];
        if (current) {
          try {
            await processGroup(current);
          } catch (err) {
            errors.push(
              `${current.displayName}: ${err instanceof Error ? err.message : "Lỗi xử lý file Drive"}`,
            );
          }
        }
      }
    }),
  );

  await prisma.autoQueueConfig.update({
    where: { id: config.id },
    data: { lastSyncedAt: new Date() },
  });

  return NextResponse.json({
    totalFiles: listed.files.length,
    totalGroups: groups.length,
    importedCount,
    skippedCount,
    errors: errors.slice(0, 15),
  });
}
