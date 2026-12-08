import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { resolveAutoQueueCredentials } from "@/lib/auto-queue/credentials";
import { markLarkRecordsListedBatch } from "@/lib/auto-queue/lark-trello";
import {
  applyBatchColorChange,
  computeMaxColorsForSizes,
  evaluatePreflightGates,
} from "@/lib/auto-queue/preflight";
import {
  extractDarkPairBase,
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
  getTemplateWizardDefaults,
} from "@/lib/auto-queue/service";
import { prisma } from "@/lib/db";
import { pairDesigns, parseDesignName } from "@/lib/designs/design-pairing";
import { enqueueBatchMockupsForDraft } from "@/lib/mockup/batch-enqueue";
import { invalidateStoreVariantQuotaCache } from "@/lib/publish/shopify-variant-quota-source";

const batchSchema = z.object({
  storeId: z.string().min(1),
  action: z.enum(["approve", "reject", "delete", "update_colors"]),
  itemIds: z.array(z.string().min(1)).min(1).max(100),
  colorMode: z.enum(["replace", "add", "remove"]).optional(),
  colors: z.array(z.string().min(1)).optional(),
});

export async function POST(request: Request) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const body = await request.json().catch(() => null);
  const parsed = batchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { storeId, action, itemIds, colorMode, colors } = parsed.data;
  const items = await prisma.autoQueueItem.findMany({
    where: {
      id: { in: itemIds },
      tenantId: session.tenantId,
      storeId,
    },
    include: {
      design: { select: { id: true, name: true, dpi: true } },
      darkDesign: { select: { id: true, name: true } },
    },
  });

  if (items.length === 0) {
    invalidateStoreVariantQuotaCache(storeId);

  return NextResponse.json({ error: "No matching items found" }, { status: 404 });
  }

  if (action === "reject") {
    const editableIds = items.filter((i) => i.status !== "APPROVED").map((i) => i.id);
    if (editableIds.length > 0) {
      await prisma.autoQueueItem.updateMany({
        where: { id: { in: editableIds }, tenantId: session.tenantId },
        data: { status: "REJECTED" },
      });
    }
    invalidateStoreVariantQuotaCache(storeId);

  return NextResponse.json({ updatedCount: editableIds.length });
  }

  if (action === "delete") {
    const deletable = items;
    const deletableIds = deletable.map((i) => i.id);
    if (deletableIds.length > 0) {
      const draftIdsToClean = [
        ...new Set(
          deletable
            .map((i) => i.wizardDraftId)
            .filter((did): did is string => Boolean(did)),
        ),
      ];
      await prisma.autoQueueItem.deleteMany({
        where: { id: { in: deletableIds }, tenantId: session.tenantId },
      });
      // Remove linked unpublished WizardDrafts ONLY if no other AutoQueueItem still references them
      if (draftIdsToClean.length > 0) {
        const stillReferenced = await prisma.autoQueueItem.findMany({
          where: { wizardDraftId: { in: draftIdsToClean } },
          select: { wizardDraftId: true },
        });
        const referencedSet = new Set(
          stillReferenced.map((r) => r.wizardDraftId).filter((did): did is string => Boolean(did)),
        );
        const orphanDraftIds = draftIdsToClean.filter((did) => !referencedSet.has(did));
        if (orphanDraftIds.length > 0) {
          await prisma.wizardDraft.deleteMany({
            where: {
              id: { in: orphanDraftIds },
              tenantId: session.tenantId,
              status: "DRAFT",
              listings: { none: {} },
            },
          });
        }
      }
      // Soft-delete auto-downloaded Lark designs that are no longer referenced by any queue item
      const candidateDesignIds = [
        ...new Set(
          deletable.flatMap((i) => (i.darkDesignId ? [i.designId, i.darkDesignId] : [i.designId])),
        ),
      ];
      if (candidateDesignIds.length > 0) {
        await prisma.design.updateMany({
          where: {
            id: { in: candidateDesignIds },
            tenantId: session.tenantId,
            OR: [
              { storagePath: { startsWith: "designs/lark/" } },
              { previewPath: { startsWith: "designs/lark/" } },
              { storagePath: { startsWith: "designs/lark-png/" } },
              { previewPath: { startsWith: "designs/lark-png/" } },
              { storagePath: { startsWith: "designs/drive-ai/" } },
              { previewPath: { startsWith: "designs/drive-ai/" } },
              { storagePath: { startsWith: "designs/upscaled/" } },
            ],
            autoQueueItems: { none: {} },
            autoQueueDarkItems: { none: {} },
            draftDesigns: { none: {} },
          },
          data: { status: "DELETED", deletedAt: new Date() },
        });
      }
    }
    invalidateStoreVariantQuotaCache(storeId);

  return NextResponse.json({ deletedCount: deletableIds.length });
  }

  const config = await getOrCreateAutoQueueConfig(session.tenantId, storeId);
  const [{ allStoreColors, toneMap }, wizardDefaults] = await Promise.all([
    getStoreColorToneMap(storeId, session.tenantId, config.defaultTemplateId),
    getTemplateWizardDefaults(storeId, config.defaultTemplateId),
  ]);

  if (action === "update_colors") {
    if (!colorMode || !colors?.length) {
      invalidateStoreVariantQuotaCache(storeId);

  return NextResponse.json({ error: "colorMode and colors are required" }, { status: 400 });
    }
    const editable = items.filter((i) => i.status !== "APPROVED" && i.status !== "REJECTED");
    const maxColors = wizardDefaults.maxColors;
    let updatedCount = 0;

    const updates = editable.map((item) => {
      const nextColors = applyBatchColorChange(item.selectedColors, colors, colorMode, maxColors);
      const isDarkOnly = !item.darkDesignId && extractDarkPairBase(item.design.name).mode === "dark";
      const preflight = evaluatePreflightGates({
        title: item.title,
        dpi: item.design.dpi,
        minDpi: config.minDpi,
        selectedColors: nextColors,
        colorToneMap: toneMap,
        hasDarkPair: Boolean(item.darkDesignId),
        isDarkOnly,
        trademarkBlacklist: config.trademarkBlacklist,
        retailPriceUsd: item.retailPriceUsd,
        costPriceUsd: item.costPriceUsd,
        minMarginUsd: Number(config.minMarginUsd),
        autoTrimmed: item.autoTrimmed,
        blockPrintifyMockups: item.blockPrintifyMockups,
      });

      const prevGates =
        item.gates && typeof item.gates === "object"
          ? (item.gates as Record<string, unknown>)
          : {};
      const wasIgnored = prevGates.ignoredWarning === true;
      const keepReady = wasIgnored && preflight.status === "FLAGGED";
      const nextGates = keepReady
        ? { ...preflight.gates, ignoredWarning: true }
        : preflight.gates;

      return prisma.autoQueueItem.update({
        where: { id: item.id },
        data: {
          selectedColors: nextColors,
          status: keepReady ? "READY_DRAFT" : preflight.status,
          gates: nextGates as unknown as object,
          issueType: keepReady ? null : preflight.issueType,
          flaggedKeyword: keepReady ? null : preflight.flaggedKeyword,
          issueMessage: keepReady ? null : preflight.issueMessage,
        },
      });
    });

    await Promise.all(updates);
    updatedCount = updates.length;

    invalidateStoreVariantQuotaCache(storeId);

  return NextResponse.json({ updatedCount });
  }

  // action === "approve": atomically claim READY_DRAFT items to prevent duplicate drafts on double-click
  const candidateReady = items.filter((i) => i.status === "READY_DRAFT");
  if (candidateReady.length === 0) {
    return NextResponse.json(
      { error: "Không có mẫu READY_DRAFT hợp lệ để approve" },
      { status: 400 },
    );
  }

  const claimTimestamp = new Date();
  const claimResult = await prisma.autoQueueItem.updateMany({
    where: {
      id: { in: candidateReady.map((i) => i.id) },
      tenantId: session.tenantId,
      storeId,
      status: "READY_DRAFT",
      wizardDraftId: null,
    },
    data: {
      status: "APPROVED",
      approvedAt: claimTimestamp,
    },
  });
  if (claimResult.count === 0) {
    return NextResponse.json(
      { error: "Các mẫu này đã được duyệt ở thao tác khác. Vui lòng tải lại trang." },
      { status: 409 },
    );
  }
  const claimedRows = await prisma.autoQueueItem.findMany({
    where: {
      id: { in: candidateReady.map((i) => i.id) },
      approvedAt: claimTimestamp,
    },
    select: { id: true },
  });
  const claimedIdSet = new Set(claimedRows.map((r) => r.id));
  const readyItems = candidateReady.filter((i) => claimedIdSet.has(i.id));
  if (readyItems.length === 0) {
    return NextResponse.json(
      { error: "Các mẫu này đã được duyệt ở thao tác khác." },
      { status: 409 },
    );
  }

  const colorIdByName = new Map(allStoreColors.map((c) => [c.name, c.id]));
  const tpl = wizardDefaults.template;
  const createdDraftIds: string[] = [];

  // Group approved items into 1 shared WizardDraft per template (splitting only if a designId collides)
  type ReadyItem = (typeof readyItems)[number];
  const draftBatches: Array<{ templateId: string | null; items: ReadyItem[] }> = [];
  for (const item of readyItems) {
    const effectiveTplId = item.templateId ?? tpl?.id ?? null;
    const itemDesignIds = item.darkDesignId ? [item.designId, item.darkDesignId] : [item.designId];
    const targetBatch = draftBatches.find((batch) => {
      if (batch.templateId !== effectiveTplId) return false;
      const used = new Set(
        batch.items.flatMap((b) => (b.darkDesignId ? [b.designId, b.darkDesignId] : [b.designId])),
      );
      return itemDesignIds.every((did) => !used.has(did));
    });
    if (targetBatch) {
      targetBatch.items.push(item);
    } else {
      draftBatches.push({ templateId: effectiveTplId, items: [item] });
    }
  }

  for (const batch of draftBatches) {
    const batchTemplate =
      batch.templateId && batch.templateId !== tpl?.id
        ? await prisma.storeMockupTemplate.findFirst({
            where: { id: batch.templateId, storeId },
            select: {
              id: true,
              enabledSizes: true,
              enabledSizesByColor: true,
              defaultPlacement: true,
              priceBySizeDefault: true,
            },
          })
        : tpl;

    const draftDesignCreates: Array<{
      designId: string;
      sortOrder: number;
      enabledColorIds: string[];
      aiContent: {
        title: string;
        description: string;
        tags: string[];
        collections: string[];
        altText: string;
      };
    }> = [];
    const pairMetaList: Array<{
      lightDesignId: string;
      darkDesignId: string;
      baseName: string;
      sortOrder: number;
      enabledColorIds: string[];
      aiContent: {
        title: string;
        description: string;
        tags: string[];
        collections: string[];
        altText: string;
      };
    }> = [];
    const allBatchColorIds = new Set<string>();
    const usedPairBaseNames = new Set<string>();
    let designSortOrder = 0;

    for (let idx = 0; idx < batch.items.length; idx++) {
      const item = batch.items[idx];
      const enabledColorIds = item.selectedColors
        .map((name) => colorIdByName.get(name))
        .filter((cid): cid is string => Boolean(cid));
      for (const cid of enabledColorIds) allBatchColorIds.add(cid);

      const aiContentPayload = {
        title: item.title,
        description: item.descriptionHtml,
        tags: item.tags,
        collections: item.collections,
        altText: item.altText,
      };

      if (item.darkDesignId && item.darkDesign) {
        // Ensure both light & dark designs carry matching pair markers so Wizard's syncDraftDesignPairs
        // ALWAYS recognizes them as 1 paired listing (light shirts -> ver sang, dark shirts -> ver toi)
        const stripSuffix = (n: string) =>
          n
            .replace(/[\s_-]*(?:ver[\s_-]*)?(?:s[aá]ng|t[oố]i|light|dark)$/i, "")
            .trim() || item.title;
        const rootName = stripSuffix(item.design.name);

        let lightName = item.design.name;
        let darkName = item.darkDesign.name;
        const parsedLight = parseDesignName(lightName);
        const parsedDark = parseDesignName(darkName);
        const initialPairing = pairDesigns([
          { id: item.designId, name: lightName },
          { id: item.darkDesignId, name: darkName },
        ]);

        if (
          initialPairing.pairs.length === 0 ||
          parsedLight?.type !== "LIGHT" ||
          parsedDark?.type !== "DARK"
        ) {
          lightName = `${rootName}_ver sang`;
          darkName = `${rootName}_ver toi`;
          await Promise.all([
            prisma.design.update({ where: { id: item.designId }, data: { name: lightName } }),
            prisma.design.update({ where: { id: item.darkDesignId }, data: { name: darkName } }),
          ]);
        }

        let finalPairing = pairDesigns([
          { id: item.designId, name: lightName },
          { id: item.darkDesignId, name: darkName },
        ]);
        let pairBaseName = finalPairing.pairs[0]?.baseName ?? `${rootName} ver`;

        // Disambiguate if two different items in the same batch somehow share the same baseName
        if (usedPairBaseNames.has(pairBaseName.toLowerCase())) {
          lightName = `${rootName} ${idx + 1}_ver sang`;
          darkName = `${rootName} ${idx + 1}_ver toi`;
          await Promise.all([
            prisma.design.update({ where: { id: item.designId }, data: { name: lightName } }),
            prisma.design.update({ where: { id: item.darkDesignId }, data: { name: darkName } }),
          ]);
          finalPairing = pairDesigns([
            { id: item.designId, name: lightName },
            { id: item.darkDesignId, name: darkName },
          ]);
          pairBaseName = finalPairing.pairs[0]?.baseName ?? `${rootName} ${idx + 1} ver`;
        }
        usedPairBaseNames.add(pairBaseName.toLowerCase());

        draftDesignCreates.push(
          {
            designId: item.designId,
            sortOrder: designSortOrder++,
            enabledColorIds,
            aiContent: aiContentPayload,
          },
          {
            designId: item.darkDesignId,
            sortOrder: designSortOrder++,
            enabledColorIds,
            aiContent: aiContentPayload,
          },
        );
        pairMetaList.push({
          lightDesignId: item.designId,
          darkDesignId: item.darkDesignId,
          baseName: pairBaseName,
          sortOrder: pairMetaList.length,
          enabledColorIds,
          aiContent: aiContentPayload,
        });
      } else {
        draftDesignCreates.push({
          designId: item.designId,
          sortOrder: designSortOrder++,
          enabledColorIds,
          aiContent: aiContentPayload,
        });
      }
    }

    const firstItem = batch.items[0];
    const templatePriceMap =
      batchTemplate?.priceBySizeDefault &&
      typeof batchTemplate.priceBySizeDefault === "object" &&
      !Array.isArray(batchTemplate.priceBySizeDefault)
        ? (batchTemplate.priceBySizeDefault as Record<string, number>)
        : null;
    const defaultTplBasePrice = wizardDefaults.basePriceUsd;
    let resolvedPriceBySizeOverride: Record<string, number> | undefined = templatePriceMap
      ? { ...templatePriceMap }
      : undefined;
    if (
      firstItem.retailPriceUsd > 0 &&
      defaultTplBasePrice != null &&
      Math.abs(firstItem.retailPriceUsd - defaultTplBasePrice) > 0.005
    ) {
      const delta = Number((firstItem.retailPriceUsd - defaultTplBasePrice).toFixed(2));
      const sizes = batchTemplate?.enabledSizes ?? [];
      if (templatePriceMap && Object.keys(templatePriceMap).length > 0) {
        resolvedPriceBySizeOverride = Object.fromEntries(
          Object.entries(templatePriceMap).map(([sz, p]) => [
            sz,
            Math.max(0.01, Number((Number(p) + delta).toFixed(2))),
          ]),
        );
      } else if (sizes.length > 0) {
        resolvedPriceBySizeOverride = Object.fromEntries(
          sizes.map((sz) => [sz, Number(firstItem.retailPriceUsd.toFixed(2))]),
        );
      }
    }

    let draft: { id: string; draftDesigns: Array<{ id: string; designId: string }> };
    try {
      draft = await prisma.wizardDraft.create({
        data: {
          tenantId: session.tenantId,
          storeId,
          designId: firstItem.designId,
          templateId: batch.templateId,
          enabledColorIds: [...allBatchColorIds],
          enabledSizes: batchTemplate?.enabledSizes ?? [],
          enabledSizesByColor: (batchTemplate?.enabledSizesByColor ?? undefined) as object | undefined,
          placementOverride: (batchTemplate?.defaultPlacement ?? undefined) as object | undefined,
          priceBySizeOverride: (resolvedPriceBySizeOverride ?? undefined) as object | undefined,
          mockupSourceMode: "AUTO",
          currentStep: 5,
          status: "DRAFT",
          aiContent: {
            title: firstItem.title,
            description: firstItem.descriptionHtml,
            tags: firstItem.tags,
            collections: firstItem.collections,
            altText: firstItem.altText,
            blockPrintifyMockups: firstItem.blockPrintifyMockups,
            source: "auto_queue",
            batchCount: batch.items.length,
          },
          draftDesigns: {
            create: draftDesignCreates,
          },
        },
        select: {
          id: true,
          draftDesigns: { select: { id: true, designId: true } },
        },
      });
    } catch (err) {
      await prisma.autoQueueItem.updateMany({
        where: { id: { in: batch.items.map((i) => i.id) }, approvedAt: claimTimestamp },
        data: { status: "READY_DRAFT", approvedAt: null, wizardDraftId: null },
      });
      throw err;
    }

    if (pairMetaList.length > 0) {
      const draftDesignIdByDesignId = new Map(
        draft.draftDesigns.map((d) => [d.designId, d.id]),
      );
      await Promise.all(
        pairMetaList.map((pair) => {
          const lightDraftDesignId = draftDesignIdByDesignId.get(pair.lightDesignId);
          const darkDraftDesignId = draftDesignIdByDesignId.get(pair.darkDesignId);
          if (!lightDraftDesignId || !darkDraftDesignId) return Promise.resolve();
          return prisma.wizardDraftDesignPair.create({
            data: {
              draftId: draft.id,
              baseName: pair.baseName,
              lightDraftDesignId,
              darkDraftDesignId,
              sortOrder: pair.sortOrder,
              enabledColorIds: pair.enabledColorIds,
              aiContent: pair.aiContent,
            },
          });
        }),
      );
    }

    await Promise.all(
      batch.items.map((item) => {
        const prevGates = (item.gates && typeof item.gates === "object"
          ? { ...(item.gates as Record<string, unknown>) }
          : {}) as Record<string, unknown>;
        delete prevGates.returnedReason;
        return prisma.autoQueueItem.update({
          where: { id: item.id },
          data: {
            status: "APPROVED",
            wizardDraftId: draft.id,
            approvedAt: new Date(),
            gates: prevGates as unknown as object,
          },
        });
      }),
    );
    createdDraftIds.push(draft.id);

    // Start rendering mockups immediately for ALL listings in this batch draft
    await enqueueBatchMockupsForDraft({
      draftId: draft.id,
      tenantId: session.tenantId,
      mode: "auto",
    }).catch((err) => {
      console.warn("[AutoQueue] Auto-enqueue mockups on approve warning:", err);
    });
  }

  // Batch-update status back to Lark Base ("Cần list" -> "Đã list") in 3 HTTP calls total
  let larkWriteBackWarning: string | null = null;
  const creds = await resolveAutoQueueCredentials(session.tenantId).catch(() => null);
  const larkAppId = creds?.larkAppId;
  const larkAppSecret = creds?.larkAppSecret;
  if (config.larkWikiToken && config.larkTableId && larkAppId && larkAppSecret) {
    const larkRecordIds = [
      ...new Set(
        readyItems
          .map((i) => i.larkRecordId)
          .filter((rid): rid is string => Boolean(rid)),
      ),
    ];
    if (larkRecordIds.length > 0) {
      try {
        const larkRes = await markLarkRecordsListedBatch({
          wikiToken: config.larkWikiToken,
          tableId: config.larkTableId,
          recordIds: larkRecordIds,
          appId: larkAppId,
          appSecret: larkAppSecret,
        });
        if (larkRes.failedRecordIds.length > 0) {
          larkWriteBackWarning = `Không cập nhật được trạng thái "Đã list" lên Lark cho ${larkRes.failedRecordIds.length} mẫu (${larkRes.error || "lỗi kết nối"}).`;
          console.warn("[AutoQueue] Lark batch write-back partial failure:", larkWriteBackWarning);
        }
      } catch (err) {
        larkWriteBackWarning = `Không cập nhật được trạng thái "Đã list" lên Lark (${err instanceof Error ? err.message : String(err)}).`;
        console.warn("[AutoQueue] Lark batch write-back failed:", err);
      }
    }
  }

  const reqInfo = getRequestInfo(request);
  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.id,
    action: "auto_queue.batch_approve",
    resourceType: "store",
    resourceId: storeId,
    metadata: { count: readyItems.length, draftIds: createdDraftIds },
    ...reqInfo,
  });

  invalidateStoreVariantQuotaCache(storeId);

  return NextResponse.json({
    approvedCount: readyItems.length,
    draftIds: createdDraftIds,
    larkWriteBackWarning,
  });
}
