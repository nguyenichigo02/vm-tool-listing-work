import { NextResponse } from "next/server";
import sharp from "sharp";
import { z } from "zod";
import { parseAIError } from "@/lib/ai/errors";
import { getAiProvider } from "@/lib/ai/factory";
import { requireFeature } from "@/lib/auth/guards";
import { generateQueueItemSeo } from "@/lib/auto-queue/ai-seo";
import { resolveAutoQueueCredentials } from "@/lib/auto-queue/credentials";
import { extractGoogleDriveRefs, fetchGoogleDriveTransparentPngs } from "@/lib/auto-queue/google-drive";
import {
  buildTshirtTitle,
  fetchLarkPendingRows,
  fetchTrelloCardImageAttachments,
  parseExcludedColorsFromNote,
  parseTrelloShortLink,
} from "@/lib/auto-queue/lark-trello";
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
  DEFAULT_PRINT_DPI,
  DEFAULT_PRINT_HEIGHT,
  DEFAULT_PRINT_WIDTH,
  detectDesignFlow,
  getTopOffsetRatioForFlow,
  liftLowDesignToTop,
  type ScaleMetadata,
  upscaleDesignToPrintSize,
} from "@/lib/auto-queue/upscale";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";
import { parseDesignName } from "@/lib/designs/design-pairing";
import { getStorage } from "@/lib/storage/local-disk";

const syncLarkSchema = z.object({
  storeId: z.string().min(1),
  limit: z.number().int().min(1).max(100).default(20),
  batchSize: z.number().int().min(1).max(20).default(4),
  skipExisting: z.boolean().default(false),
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

  const { storeId, limit, batchSize, skipExisting } = parsed.data;
  const store = await prisma.store.findFirst({
    where: { id: storeId, tenantId: session.tenantId, deletedAt: null },
    select: { id: true, defaultPriceUsd: true },
  });
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const config = await getOrCreateAutoQueueConfig(session.tenantId, storeId);

  if (!config.larkWikiToken || !config.larkTableId) {
    return NextResponse.json(
      { error: "Vui lòng cấu hình Lark Wiki Token và Table ID (VD: tblF3JYgvfbvzQQW) cho store này." },
      { status: 400 },
    );
  }

  const [{ colors: storeColors, allStoreColors, toneMap }, wizardDefaults] = await Promise.all([
    getStoreColorToneMap(storeId, session.tenantId, config.defaultTemplateId),
    getTemplateWizardDefaults(storeId, config.defaultTemplateId),
  ]);

  const defaultTemplate = wizardDefaults.template;
  const templateDefaultTags = wizardDefaults.defaultTags;
  const templateDefaultCollections = wizardDefaults.defaultCollections;
  const productTypeForAi = defaultTemplate?.blueprintTitle || defaultTemplate?.name || "Unisex T-Shirt";
  const aiProviderInfo = await getAiProvider(session.tenantId).catch(() => null);

  const maxColors = wizardDefaults.maxColors;
  const defaultColorNames =
    wizardDefaults.templateColorNames.length > 0
      ? wizardDefaults.templateColorNames
      : storeColors.slice(0, maxColors).map((c) => c.name);
  const legacyFirst8Colors = allStoreColors.slice(0, Math.min(8, maxColors)).map((c) => c.name);
  const defaultPrice = wizardDefaults.basePriceUsd ?? (Number(store.defaultPriceUsd) || 32.99);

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

  const processRow = async (row: (typeof pendingRows)[number]) => {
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
        tags: true,
        collections: true,
        gates: true,
        darkDesignId: true,
        selectedColors: true,
        retailPriceUsd: true,
        costPriceUsd: true,
        autoTrimmed: true,
        blockPrintifyMockups: true,
        flowType: true,
        design: {
          select: { id: true, name: true, width: true, height: true, dpi: true, storagePath: true, previewPath: true },
        },
        darkDesign: {
          select: { id: true, width: true, height: true, dpi: true, storagePath: true, previewPath: true },
        },
      },
    });
    if (exists) {
      const isLegacyImport =
        exists.status !== "APPROVED" &&
        (exists.title.endsWith("Unisex Graphic Tee") ||
          exists.design.storagePath.startsWith("designs/lark/") ||
          Boolean(exists.design.previewPath?.startsWith("designs/lark/")));
      if (!isLegacyImport) {
        // Sync unapproved items with Wizard template defaults (tags, collections, colors, & accurate tone preflight)
        if (exists.status !== "APPROVED") {
          const isLegacyHardcodedTags =
            exists.tags.length === 4 &&
            exists.tags[0] === "T-shirts" &&
            exists.tags[1] === "DTG" &&
            exists.tags[2] === "Unisex" &&
            exists.tags[3] === "Cotton";
          const isLegacyCollections =
            (exists.collections.length === 1 &&
              (exists.collections[0] === "New Arrivals" ||
                (row.collection && exists.collections[0] === row.collection))) &&
            JSON.stringify(exists.collections) !== JSON.stringify(templateDefaultCollections);
          const isLegacyFirst8Colors =
            legacyFirst8Colors.length > 0 &&
            exists.selectedColors.length === legacyFirst8Colors.length &&
            exists.selectedColors.every((c, idx) => c === legacyFirst8Colors[idx]) &&
            JSON.stringify(exists.selectedColors) !== JSON.stringify(defaultColorNames);

          const nextColorsForExisting = isLegacyFirst8Colors
            ? (() => {
                const ex = parseExcludedColorsFromNote(row.note, row.storeTitleNote);
                const filt =
                  ex.length > 0
                    ? defaultColorNames.filter((c) => !ex.includes(c.toLowerCase()))
                    : defaultColorNames;
                return filt.length > 0 ? filt : defaultColorNames.slice(0, 1);
              })()
            : exists.selectedColors;

          // Normalize any existing unapproved design / darkDesign whose canvas is not exact 4200x4800
          if (
            exists.design.width !== DEFAULT_PRINT_WIDTH ||
            exists.design.height !== DEFAULT_PRINT_HEIGHT
          ) {
            try {
              const rawBuf = await storage.getBuffer(exists.design.storagePath);
              const existingFlow = exists.flowType === "AI_UPSCALE" ? "AI_UPSCALE" : "STANDARD";
              const scaled = await upscaleDesignToPrintSize({
                inputBuffer: rawBuf,
                targetWidth: DEFAULT_PRINT_WIDTH,
                targetHeight: DEFAULT_PRINT_HEIGHT,
                targetDpi: DEFAULT_PRINT_DPI,
                autoTrim: config.autoTrimWhitespace,
                topOffsetRatio: getTopOffsetRatioForFlow(existingFlow),
              });
              const scaledKey = `designs/upscaled/${exists.design.id}_${scaled.width}x${scaled.height}.png`;
              await storage.putBuffer(scaledKey, scaled.buffer, "image/png");
              await prisma.design.update({
                where: { id: exists.design.id },
                data: {
                  storagePath: scaledKey,
                  previewPath: scaledKey,
                  width: scaled.width,
                  height: scaled.height,
                  dpi: scaled.dpi,
                  fileSizeBytes: scaled.buffer.length,
                },
              });
              exists.design.dpi = scaled.dpi;
              exists.design.width = scaled.width;
              exists.design.height = scaled.height;
              exists.design.storagePath = scaledKey;
            } catch (normErr) {
              console.warn("[LarkSync] Existing design 4200x4800 normalize warning:", normErr);
            }
          } else if (
            config.autoTrimWhitespace &&
            !exists.design.storagePath.endsWith("_lifted.png")
          ) {
            try {
              const rawBuf = await storage.getBuffer(exists.design.storagePath);
              const lifted = await liftLowDesignToTop(rawBuf, {
                maxTopPaddingRatio: 0.03,
                targetDpi: exists.design.dpi ?? DEFAULT_PRINT_DPI,
              });
              if (lifted.lifted) {
                const liftedKey = `designs/upscaled/${exists.design.id}_${lifted.width}x${lifted.height}_lifted.png`;
                await storage.putBuffer(liftedKey, lifted.buffer, "image/png");
                await prisma.design.update({
                  where: { id: exists.design.id },
                  data: {
                    storagePath: liftedKey,
                    previewPath: liftedKey,
                    fileSizeBytes: lifted.buffer.length,
                  },
                });
                exists.design.storagePath = liftedKey;
              }
            } catch (liftErr) {
              console.warn("[LarkSync] Existing design vertical lift warning:", liftErr);
            }
          }
          if (
            exists.darkDesign &&
            (exists.darkDesign.width !== DEFAULT_PRINT_WIDTH ||
              exists.darkDesign.height !== DEFAULT_PRINT_HEIGHT)
          ) {
            try {
              const darkRawBuf = await storage.getBuffer(exists.darkDesign.storagePath);
              const existingDarkFlow = exists.flowType === "AI_UPSCALE" ? "AI_UPSCALE" : "STANDARD";
              const darkScaled = await upscaleDesignToPrintSize({
                inputBuffer: darkRawBuf,
                targetWidth: DEFAULT_PRINT_WIDTH,
                targetHeight: DEFAULT_PRINT_HEIGHT,
                targetDpi: DEFAULT_PRINT_DPI,
                autoTrim: config.autoTrimWhitespace,
                topOffsetRatio: getTopOffsetRatioForFlow(existingDarkFlow),
              });
              const darkScaledKey = `designs/upscaled/${exists.darkDesign.id}_${darkScaled.width}x${darkScaled.height}.png`;
              await storage.putBuffer(darkScaledKey, darkScaled.buffer, "image/png");
              await prisma.design.update({
                where: { id: exists.darkDesign.id },
                data: {
                  storagePath: darkScaledKey,
                  previewPath: darkScaledKey,
                  width: darkScaled.width,
                  height: darkScaled.height,
                  dpi: darkScaled.dpi,
                  fileSizeBytes: darkScaled.buffer.length,
                },
              });
            } catch (normErr) {
              console.warn("[LarkSync] Existing darkDesign 4200x4800 normalize warning:", normErr);
            }
          } else if (
            exists.darkDesign &&
            config.autoTrimWhitespace &&
            !exists.darkDesign.storagePath.endsWith("_lifted.png")
          ) {
            try {
              const darkRawBuf = await storage.getBuffer(exists.darkDesign.storagePath);
              const lifted = await liftLowDesignToTop(darkRawBuf, {
                maxTopPaddingRatio: 0.03,
                targetDpi: exists.darkDesign.dpi ?? DEFAULT_PRINT_DPI,
              });
              if (lifted.lifted) {
                const liftedKey = `designs/upscaled/${exists.darkDesign.id}_${lifted.width}x${lifted.height}_lifted.png`;
                await storage.putBuffer(liftedKey, lifted.buffer, "image/png");
                await prisma.design.update({
                  where: { id: exists.darkDesign.id },
                  data: {
                    storagePath: liftedKey,
                    previewPath: liftedKey,
                    fileSizeBytes: lifted.buffer.length,
                  },
                });
              }
            } catch (liftErr) {
              console.warn("[LarkSync] Existing darkDesign vertical lift warning:", liftErr);
            }
          }

          const reEval = evaluatePreflightGates({
            title: exists.title,
            dpi: exists.design.dpi,
            minDpi: config.minDpi,
            selectedColors: nextColorsForExisting,
            colorToneMap: toneMap,
            hasDarkPair: Boolean(exists.darkDesignId),
            trademarkBlacklist: config.trademarkBlacklist,
            retailPriceUsd: exists.retailPriceUsd,
            costPriceUsd: exists.costPriceUsd,
            minMarginUsd: Number(config.minMarginUsd),
            autoTrimmed: exists.autoTrimmed,
            blockPrintifyMockups: exists.blockPrintifyMockups,
          });

          const prevIgnored =
            Boolean((exists.gates as Record<string, unknown> | null)?.ignoredWarning);
          const bypassFlagged = prevIgnored && reEval.status === "FLAGGED";
          const finalStatus = bypassFlagged ? "READY_DRAFT" : reEval.status;
          const finalGates = bypassFlagged
            ? {
                ...reEval.gates,
                dpi: reEval.gates.dpi === "warn" ? "pass" : reEval.gates.dpi,
                pair: reEval.gates.pair === "warn" ? "pass" : reEval.gates.pair,
                ignoredWarning: true,
              }
            : reEval.gates;

          const needsUpdate =
            isLegacyHardcodedTags ||
            isLegacyCollections ||
            isLegacyFirst8Colors ||
            finalStatus !== exists.status;

          if (needsUpdate) {
            await prisma.autoQueueItem.update({
              where: { id: exists.id },
              data: {
                ...(isLegacyHardcodedTags ? { tags: templateDefaultTags } : {}),
                ...(isLegacyCollections ? { collections: templateDefaultCollections } : {}),
                ...(isLegacyFirst8Colors ? { selectedColors: nextColorsForExisting } : {}),
                status: finalStatus,
                gates: finalGates as unknown as object,
                issueType: bypassFlagged ? null : reEval.issueType,
                flaggedKeyword: bypassFlagged ? null : reEval.flaggedKeyword,
                issueMessage: bypassFlagged ? null : reEval.issueMessage,
              },
            });
          }
        }

        // Backfill missing ver_toi (darkDesignId) on already-imported unapproved items
        const existingShortLink = parseTrelloShortLink(row.linkDesign);
        const directDriveRefs = !existingShortLink
          ? extractGoogleDriveRefs([row.linkDesign, row.note, row.storeTitleNote])
          : [];
        if (
          exists.status !== "APPROVED" &&
          !exists.darkDesignId &&
          ((existingShortLink && trelloKey && trelloToken) || directDriveRefs.length > 0)
        ) {
          try {
            const atts =
              existingShortLink && trelloKey && trelloToken
                ? await fetchTrelloCardImageAttachments({
                    shortLink: existingShortLink,
                    apiKey: trelloKey,
                    token: trelloToken,
                    ideaTitle: row.ideaTitle,
                    extraDriveTexts: [row.linkDesign, row.note, row.storeTitleNote],
                    onlyDark: true,
                  })
                : (
                    await fetchGoogleDriveTransparentPngs({
                      refs: directDriveRefs,
                      ideaTitle: row.ideaTitle,
                    })
                  ).images.filter((a) => a.isDark);
            const darkAtt = atts.find((a) => a.isDark);
            if (darkAtt) {
              const dMeta = await sharp(darkAtt.buffer, { limitInputPixels: false }).metadata();
              let dWidth = dMeta.width || 1000;
              let dHeight = dMeta.height || 1200;
              let dDpi = dMeta.density || 150;
              let darkBuffer = darkAtt.buffer;
              let darkMime = darkAtt.mimeType;
              if (dWidth !== DEFAULT_PRINT_WIDTH || dHeight !== DEFAULT_PRINT_HEIGHT) {
                const darkFlow = exists.flowType === "AI_UPSCALE" ? "AI_UPSCALE" : "STANDARD";
                const darkScaled = await upscaleDesignToPrintSize({
                  inputBuffer: darkAtt.buffer,
                  targetWidth: DEFAULT_PRINT_WIDTH,
                  targetHeight: DEFAULT_PRINT_HEIGHT,
                  targetDpi: DEFAULT_PRINT_DPI,
                  autoTrim: config.autoTrimWhitespace,
                  topOffsetRatio: getTopOffsetRatioForFlow(darkFlow),
                });
                darkBuffer = darkScaled.buffer;
                darkMime = "image/png";
                dWidth = darkScaled.width;
                dHeight = darkScaled.height;
                dDpi = darkScaled.dpi;
              } else if (config.autoTrimWhitespace) {
                const lifted = await liftLowDesignToTop(darkAtt.buffer, {
                  maxTopPaddingRatio: 0.03,
                  targetDpi: dDpi,
                });
                if (lifted.lifted) {
                  darkBuffer = lifted.buffer;
                  darkMime = "image/png";
                  dWidth = lifted.width;
                  dHeight = lifted.height;
                }
              }
              const darkKey = `designs/upscaled/${row.recordId}_dark_${dWidth}x${dHeight}_${Date.now()}.png`;
              await storage.putBuffer(darkKey, darkBuffer, darkMime);
              const darkDesignRow = await prisma.design.create({
                data: {
                  tenantId: session.tenantId,
                  storeId,
                  ownerUserId: session.id,
                  name: `${row.ideaTitle}_ver toi`,
                  originalFilename: darkAtt.name,
                  storagePath: darkKey,
                  previewPath: darkKey,
                  width: dWidth,
                  height: dHeight,
                  dpi: dDpi,
                  fileSizeBytes: darkBuffer.length,
                  mimeType: darkMime,
                },
                select: { id: true },
              });
              // Ensure primary light design carries "_ver sang" so Wizard pairs it cleanly with "_ver toi"
              if (parseDesignName(exists.design.name)?.type !== "LIGHT") {
                await prisma.design.update({
                  where: { id: exists.design.id },
                  data: { name: `${row.ideaTitle}_ver sang` },
                });
              }
              const ex = parseExcludedColorsFromNote(row.note, row.storeTitleNote);
              const unlockedColors =
                ex.length > 0
                  ? defaultColorNames.filter((c) => !ex.includes(c.toLowerCase()))
                  : defaultColorNames;
              const nextColors = unlockedColors.length > 0 ? unlockedColors : exists.selectedColors;
              const rePreflight = evaluatePreflightGates({
                title: exists.title,
                dpi: exists.design.dpi,
                minDpi: config.minDpi,
                selectedColors: nextColors,
                colorToneMap: toneMap,
                hasDarkPair: true,
                trademarkBlacklist: config.trademarkBlacklist,
                retailPriceUsd: exists.retailPriceUsd,
                costPriceUsd: exists.costPriceUsd,
                minMarginUsd: Number(config.minMarginUsd),
                autoTrimmed: exists.autoTrimmed,
                blockPrintifyMockups: exists.blockPrintifyMockups,
              });
              await prisma.autoQueueItem.update({
                where: { id: exists.id },
                data: {
                  darkDesignId: darkDesignRow.id,
                  selectedColors: nextColors,
                  status: rePreflight.status,
                  gates: rePreflight.gates as unknown as object,
                  issueType: rePreflight.issueType,
                  flaggedKeyword: rePreflight.flaggedKeyword,
                  issueMessage: rePreflight.issueMessage,
                },
              });
              replacedCount++;
            }
          } catch (backfillErr) {
            console.warn("[LarkSync] Dark backfill warning:", backfillErr);
          }
        }
        skippedCount++;
        return;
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

    let darkDesign: {
      id: string;
      name: string;
      width: number;
      height: number;
      dpi: number | null;
      storagePath: string;
    } | null = null;
    if (design) {
      darkDesign = await prisma.design.findFirst({
        where: {
          tenantId: session.tenantId,
          storeId,
          name: { equals: `${row.ideaTitle}_ver toi`, mode: "insensitive" },
          status: "ACTIVE",
          deletedAt: null,
          AND: [
            { NOT: { storagePath: { startsWith: "designs/lark/" } } },
            { NOT: { previewPath: { startsWith: "designs/lark/" } } },
          ],
        },
        select: { id: true, name: true, width: true, height: true, dpi: true, storagePath: true },
      });
    }
    const shortLink = parseTrelloShortLink(row.linkDesign);
    const directDriveRefs = !shortLink
      ? extractGoogleDriveRefs([row.linkDesign, row.note, row.storeTitleNote])
      : [];

    let primaryRawBuffer: Buffer | undefined;
    let darkRawBuffer: Buffer | undefined;
    let resolvedTitle = row.ideaTitle;
    let isDarkOnly = false;
    let isLightOnly = false;

    if (!design && ((shortLink && trelloKey && trelloToken) || directDriveRefs.length > 0)) {
      try {
        const attachments =
          shortLink && trelloKey && trelloToken
            ? await fetchTrelloCardImageAttachments({
                shortLink,
                apiKey: trelloKey,
                token: trelloToken,
                ideaTitle: row.hasExplicitTitle ? row.ideaTitle : undefined,
                extraDriveTexts: [row.linkDesign, row.note, row.storeTitleNote],
              })
            : (
                await fetchGoogleDriveTransparentPngs({
                  refs: directDriveRefs,
                  ideaTitle: row.hasExplicitTitle ? row.ideaTitle : undefined,
                })
              ).images;
        if (attachments.length === 0) {
          errors.push(
            `${row.ideaTitle}: ${shortLink ? `Trello card ${shortLink}` : "Link Google Drive"} chưa có file PNG tách nền (nền trong suốt)`,
          );
          return;
        }
        const primary = attachments.find((att) => !att.isDark) ?? attachments[0];
        const darkAtt = attachments.find((att) => att.isDark && att.id !== primary.id) ?? null;
        primaryRawBuffer = primary.buffer;
        darkRawBuffer = darkAtt?.buffer;

        const parsedPrimaryName = extractDarkPairBase(primary.name);
        if (!row.hasExplicitTitle && parsedPrimaryName.displayName) {
          resolvedTitle = parsedPrimaryName.displayName;
        }
        isDarkOnly = !darkAtt && (primary.isDark || parsedPrimaryName.mode === "dark");
        isLightOnly = !darkAtt && parsedPrimaryName.mode === "light";

        const meta = await sharp(primary.buffer, { limitInputPixels: false }).metadata();
        const width = meta.width || 1000;
        const height = meta.height || 1200;
        const dpi = meta.density || 150;

        const ts = Date.now();
        const designKey = `designs/lark-png/${row.recordId}_${ts}.png`;
        await storage.putBuffer(designKey, primary.buffer, primary.mimeType);

        const primaryDesignName =
          darkAtt || isLightOnly
            ? `${resolvedTitle}_ver sang`
            : isDarkOnly
              ? `${resolvedTitle}_ver toi`
              : resolvedTitle;

        design = await prisma.design.create({
          data: {
            tenantId: session.tenantId,
            storeId,
            ownerUserId: session.id,
            name: primaryDesignName,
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

        if (darkAtt) {
          const dMeta = await sharp(darkAtt.buffer, { limitInputPixels: false }).metadata();
          const dWidth = dMeta.width || 1000;
          const dHeight = dMeta.height || 1200;
          const dDpi = dMeta.density || 150;
          const darkKey = `designs/lark-png/${row.recordId}_dark_${ts}.png`;
          await storage.putBuffer(darkKey, darkAtt.buffer, darkAtt.mimeType);

          darkDesign = await prisma.design.create({
            data: {
              tenantId: session.tenantId,
              storeId,
              ownerUserId: session.id,
              name: `${resolvedTitle}_ver toi`,
              originalFilename: darkAtt.name,
              storagePath: darkKey,
              previewPath: darkKey,
              width: dWidth,
              height: dHeight,
              dpi: dDpi,
              fileSizeBytes: darkAtt.buffer.length,
              mimeType: darkAtt.mimeType,
            },
            select: { id: true, name: true, width: true, height: true, dpi: true, storagePath: true },
          });
        }
      } catch (err) {
        errors.push(`${row.ideaTitle}: ${err instanceof Error ? err.message : "Lỗi tải Trello"}`);
        return;
      }
    }

    const hasDarkPair = Boolean(darkDesign);

    if (!design) {
      errors.push(
        `${row.ideaTitle}: Chưa có file trong Designs và thiếu TRELLO_API_KEY/TRELLO_TOKEN để tự tải từ Trello`,
      );
      return;
    }

    // Apply negative color rules like "no Black" from Lark columns, then match artwork tone if single-variant
    const excluded = parseExcludedColorsFromNote(row.note, row.storeTitleNote);
    const baseColors =
      excluded.length > 0
        ? defaultColorNames.filter((c) => !excluded.includes(c.toLowerCase()))
        : defaultColorNames;
    const allStoreColorNames = storeColors.map((c) => c.name);
    let toneMatchedColors = baseColors;
    if (!hasDarkPair && isDarkOnly) {
      toneMatchedColors = filterDarkColors(baseColors, toneMap, allStoreColorNames).slice(
        0,
        maxColors,
      );
    } else if (!hasDarkPair && isLightOnly) {
      toneMatchedColors = filterLightColors(baseColors, toneMap, allStoreColorNames).slice(
        0,
        maxColors,
      );
    }
    const selectedColors =
      toneMatchedColors.length > 0 ? toneMatchedColors : defaultColorNames.slice(0, 1);

    const title = buildTshirtTitle(resolvedTitle);
    const defaultCollections = [...templateDefaultCollections];
    let descriptionHtml = formatDescriptionHtml(
      `<p>Original <strong>${resolvedTitle}</strong> graphic artwork printed on soft unisex cotton tee.</p>`,
    );
    const tags = [...templateDefaultTags];
    const collections = defaultCollections;
    let altText = "";
    let aiGenerated = false;

    const combinedNote =
      [row.designFlowTag, row.note, row.storeTitleNote].filter(Boolean).join(" | ") || null;
    const flowType = row.isAiDesign
      ? "AI_UPSCALE"
      : detectDesignFlow({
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

    const needsPrimaryNormalize =
      flowType === "AI_UPSCALE" ||
      design.width !== DEFAULT_PRINT_WIDTH ||
      design.height !== DEFAULT_PRINT_HEIGHT;
    const needsDarkNormalize = Boolean(
      darkDesign &&
        (flowType === "AI_UPSCALE" ||
          darkDesign.width !== DEFAULT_PRINT_WIDTH ||
          darkDesign.height !== DEFAULT_PRINT_HEIGHT),
    );

    const primaryDesignRef = design;
    const darkDesignRef = darkDesign;

    // Run primary 4200x4800 normalize, dark 4200x4800 normalize, and AI SEO concurrently
    await Promise.all([
      needsPrimaryNormalize
        ? (async () => {
            try {
              const rawBuf = primaryRawBuffer ?? (await storage.getBuffer(primaryDesignRef.storagePath));
              const scaled = await upscaleDesignToPrintSize({
                inputBuffer: rawBuf,
                targetWidth: DEFAULT_PRINT_WIDTH,
                targetHeight: DEFAULT_PRINT_HEIGHT,
                targetDpi: DEFAULT_PRINT_DPI,
                autoTrim: config.autoTrimWhitespace,
                topOffsetRatio: getTopOffsetRatioForFlow(flowType),
              });
              const scaledKey = `designs/upscaled/${primaryDesignRef.id}_${scaled.width}x${scaled.height}.png`;
              await storage.putBuffer(scaledKey, scaled.buffer, "image/png");
              await prisma.design.update({
                where: { id: primaryDesignRef.id },
                data: {
                  storagePath: scaledKey,
                  previewPath: scaledKey,
                  width: scaled.width,
                  height: scaled.height,
                  dpi: scaled.dpi,
                  fileSizeBytes: scaled.buffer.length,
                },
              });
              primaryDesignRef.storagePath = scaledKey;
              effectiveDpi = scaled.dpi;
              scaleMetadata = {
                originalWidth: primaryDesignRef.width,
                originalHeight: primaryDesignRef.height,
                targetWidth: scaled.width,
                targetHeight: scaled.height,
                targetDpi: scaled.dpi,
                engine: scaled.engine,
                scaledStoragePath: scaledKey,
                summary: `${primaryDesignRef.width}x${primaryDesignRef.height} -> ${scaled.width}x${scaled.height} (${scaled.dpi}DPI${flowType === "AI_UPSCALE" ? " · sát lề trên" : ""} · ${scaled.engine})`,
              };
            } catch (err) {
              console.warn("[LarkSync] Upscale fallback warning:", err);
            }
          })()
        : config.autoTrimWhitespace
          ? (async () => {
              try {
                const rawBuf =
                  primaryRawBuffer ?? (await storage.getBuffer(primaryDesignRef.storagePath));
                const lifted = await liftLowDesignToTop(rawBuf, {
                  maxTopPaddingRatio: 0.03,
                  targetDpi: primaryDesignRef.dpi ?? DEFAULT_PRINT_DPI,
                });
                if (lifted.lifted) {
                  const liftedKey = `designs/upscaled/${primaryDesignRef.id}_${lifted.width}x${lifted.height}_lifted.png`;
                  await storage.putBuffer(liftedKey, lifted.buffer, "image/png");
                  await prisma.design.update({
                    where: { id: primaryDesignRef.id },
                    data: {
                      storagePath: liftedKey,
                      previewPath: liftedKey,
                      fileSizeBytes: lifted.buffer.length,
                    },
                  });
                  primaryDesignRef.storagePath = liftedKey;
                  scaleMetadata = {
                    ...scaleMetadata,
                    scaledStoragePath: liftedKey,
                    summary: `ORIGINAL ${lifted.width}x${lifted.height} (nâng lên ${lifted.shiftedPx}px)`,
                  };
                }
              } catch (err) {
                console.warn("[LarkSync] Primary vertical lift warning:", err);
              }
            })()
          : Promise.resolve(),
      needsDarkNormalize && darkDesignRef
        ? (async () => {
            try {
              const rawBuf = darkRawBuffer ?? (await storage.getBuffer(darkDesignRef.storagePath));
              const darkScaled = await upscaleDesignToPrintSize({
                inputBuffer: rawBuf,
                targetWidth: DEFAULT_PRINT_WIDTH,
                targetHeight: DEFAULT_PRINT_HEIGHT,
                targetDpi: DEFAULT_PRINT_DPI,
                autoTrim: config.autoTrimWhitespace,
                topOffsetRatio: getTopOffsetRatioForFlow(flowType),
              });
              const darkScaledKey = `designs/upscaled/${darkDesignRef.id}_${darkScaled.width}x${darkScaled.height}.png`;
              await storage.putBuffer(darkScaledKey, darkScaled.buffer, "image/png");
              await prisma.design.update({
                where: { id: darkDesignRef.id },
                data: {
                  storagePath: darkScaledKey,
                  previewPath: darkScaledKey,
                  width: darkScaled.width,
                  height: darkScaled.height,
                  dpi: darkScaled.dpi,
                  fileSizeBytes: darkScaled.buffer.length,
                },
              });
            } catch (err) {
              console.warn("[LarkSync] Dark pair upscale warning:", err);
            }
          })()
        : darkDesignRef && config.autoTrimWhitespace
          ? (async () => {
              try {
                const rawBuf =
                  darkRawBuffer ?? (await storage.getBuffer(darkDesignRef.storagePath));
                const lifted = await liftLowDesignToTop(rawBuf, {
                  maxTopPaddingRatio: 0.03,
                  targetDpi: darkDesignRef.dpi ?? DEFAULT_PRINT_DPI,
                });
                if (lifted.lifted) {
                  const liftedKey = `designs/upscaled/${darkDesignRef.id}_${lifted.width}x${lifted.height}_lifted.png`;
                  await storage.putBuffer(liftedKey, lifted.buffer, "image/png");
                  await prisma.design.update({
                    where: { id: darkDesignRef.id },
                    data: {
                      storagePath: liftedKey,
                      previewPath: liftedKey,
                      fileSizeBytes: lifted.buffer.length,
                    },
                  });
                }
              } catch (err) {
                console.warn("[LarkSync] Dark pair vertical lift warning:", err);
              }
            })()
          : Promise.resolve(),
      aiProviderInfo
        ? (async () => {
            try {
              const seo = await generateQueueItemSeo({
                tenantId: session.tenantId,
                generator: aiProviderInfo.generator,
                aiConfig: aiProviderInfo.config,
                designName: resolvedTitle,
                designImagePath: primaryDesignRef.storagePath,
                designImageBuffer: primaryRawBuffer,
                productType: productTypeForAi,
                selectedColors,
                existingCollections: defaultCollections,
                fallbackDescriptionHtml: descriptionHtml,
                fallbackTags: tags,
                fallbackAltText: "",
              });
              descriptionHtml = seo.descriptionHtml;
              altText = seo.altText;
              aiGenerated = true;
            } catch (aiErr) {
              const parsedAiErr = parseAIError(aiErr);
              errors.push(`${resolvedTitle} (AI SEO): ${parsedAiErr.userMessage}`);
            }
          })()
        : Promise.resolve(),
    ]);

    const preflight = evaluatePreflightGates({
      title,
      dpi: effectiveDpi,
      minDpi: config.minDpi,
      selectedColors,
      colorToneMap: toneMap,
      hasDarkPair,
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
        designId: design.id,
        darkDesignId: darkDesign?.id ?? null,
        templateId: defaultTemplate?.id ?? null,
        sheetRowKey,
        larkRecordId: row.recordId,
        trelloCardUrl: row.linkDesign,
        status: preflight.status,
        title,
        descriptionHtml,
        tags,
        collections,
        altText,
        aiGenerated,
        selectedColors,
        retailPriceUsd: defaultPrice,
        costPriceUsd: wizardDefaults.estimatedCostUsd,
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
  };

  // Partition pending rows into already-imported vs new so each HTTP request only processes
  // a small safe chunk (default 4 new rows) — prevents Nginx timeout & PM2 OOM (HTTP 502).
  const allSheetKeys = pendingRows.map((r) => `LARK-${r.recordId}`);
  const existingKeysSet = new Set(
    (
      await prisma.autoQueueItem.findMany({
        where: {
          tenantId: session.tenantId,
          storeId,
          sheetRowKey: { in: allSheetKeys },
        },
        select: { sheetRowKey: true },
      })
    ).map((x) => x.sheetRowKey),
  );

  const existingRows = pendingRows.filter((r) => existingKeysSet.has(`LARK-${r.recordId}`));
  const newRows = pendingRows.filter((r) => !existingKeysSet.has(`LARK-${r.recordId}`));
  const batchNewRows = newRows.slice(0, batchSize);
  const rowsToProcess = skipExisting ? batchNewRows : [...existingRows, ...batchNewRows];

  // Cap row concurrency to 2 so simultaneous raw PNG downloads + sharp pipelines stay well under PM2 RAM limit
  const SYNC_CONCURRENCY = 2;
  let nextRowIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(SYNC_CONCURRENCY, rowsToProcess.length) }, async () => {
      while (nextRowIdx < rowsToProcess.length) {
        const current = rowsToProcess[nextRowIdx++];
        if (current) await processRow(current);
      }
    }),
  );

  await prisma.autoQueueConfig.update({
    where: { id: config.id },
    data: { lastSyncedAt: new Date() },
  });

  const remainingNew = Math.max(0, newRows.length - batchNewRows.length);

  return NextResponse.json({
    foundPending: pendingRows.length,
    remainingNew,
    importedCount,
    skippedCount,
    replacedCount,
    errors,
  });
}
