import { NextResponse } from "next/server";
import { z } from "zod";
import { getRequestInfo, logAudit } from "@/lib/audit";
import { requireFeature } from "@/lib/auth/guards";
import { resolveAutoQueueCredentials } from "@/lib/auto-queue/credentials";
import { markLarkRecordListed } from "@/lib/auto-queue/lark-trello";
import {
  applyBatchColorChange,
  computeMaxColorsForSizes,
  evaluatePreflightGates,
} from "@/lib/auto-queue/preflight";
import {
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
  getTemplateWizardDefaults,
} from "@/lib/auto-queue/service";
import { prisma } from "@/lib/db";
import { pairDesigns, parseDesignName } from "@/lib/designs/design-pairing";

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
      // Remove linked unpublished WizardDrafts so deleted approved items don't leave broken drafts behind
      if (draftIdsToClean.length > 0) {
        await prisma.wizardDraft.deleteMany({
          where: {
            id: { in: draftIdsToClean },
            tenantId: session.tenantId,
            status: "DRAFT",
            listings: { none: {} },
          },
        });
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
    return NextResponse.json({ deletedCount: deletableIds.length });
  }

  const config = await getOrCreateAutoQueueConfig(session.tenantId, storeId);
  const [{ allStoreColors, toneMap }, wizardDefaults] = await Promise.all([
    getStoreColorToneMap(storeId, session.tenantId, config.defaultTemplateId),
    getTemplateWizardDefaults(storeId, config.defaultTemplateId),
  ]);

  if (action === "update_colors") {
    if (!colorMode || !colors?.length) {
      return NextResponse.json({ error: "colorMode and colors are required" }, { status: 400 });
    }
    const editable = items.filter((i) => i.status !== "APPROVED" && i.status !== "REJECTED");
    const maxColors = wizardDefaults.maxColors;
    let updatedCount = 0;

    for (const item of editable) {
      const nextColors = applyBatchColorChange(item.selectedColors, colors, colorMode, maxColors);
      const preflight = evaluatePreflightGates({
        title: item.title,
        dpi: item.design.dpi,
        minDpi: config.minDpi,
        selectedColors: nextColors,
        colorToneMap: toneMap,
        hasDarkPair: Boolean(item.darkDesignId),
        trademarkBlacklist: config.trademarkBlacklist,
        retailPriceUsd: item.retailPriceUsd,
        costPriceUsd: item.costPriceUsd,
        minMarginUsd: Number(config.minMarginUsd),
        autoTrimmed: item.autoTrimmed,
        blockPrintifyMockups: item.blockPrintifyMockups,
      });

      await prisma.autoQueueItem.update({
        where: { id: item.id },
        data: {
          selectedColors: nextColors,
          status: preflight.status,
          gates: preflight.gates as unknown as object,
          issueType: preflight.issueType,
          flaggedKeyword: preflight.flaggedKeyword,
          issueMessage: preflight.issueMessage,
        },
      });
      updatedCount++;
    }

    return NextResponse.json({ updatedCount });
  }

  // action === "approve": create WizardDraft per approved item so existing publish pipeline executes cleanly
  const readyItems = items.filter((i) => i.status === "READY_DRAFT");
  if (readyItems.length === 0) {
    return NextResponse.json(
      { error: "Không có mẫu READY_DRAFT hợp lệ để approve" },
      { status: 400 },
    );
  }

  const colorIdByName = new Map(allStoreColors.map((c) => [c.name, c.id]));
  const tpl = wizardDefaults.template;
  const createdDraftIds: string[] = [];

  for (const item of readyItems) {
    const enabledColorIds = item.selectedColors
      .map((name) => colorIdByName.get(name))
      .filter((cid): cid is string => Boolean(cid));

    const aiContentPayload = {
      title: item.title,
      description: item.descriptionHtml,
      tags: item.tags,
      collections: item.collections,
      altText: item.altText,
    };

    const draftDesignCreates = item.darkDesignId
      ? [
          {
            designId: item.designId,
            sortOrder: 0,
            enabledColorIds,
            aiContent: aiContentPayload,
          },
          {
            designId: item.darkDesignId,
            sortOrder: 1,
            enabledColorIds,
            aiContent: aiContentPayload,
          },
        ]
      : [
          {
            designId: item.designId,
            sortOrder: 0,
            enabledColorIds,
            aiContent: aiContentPayload,
          },
        ];

    // Ensure both light & dark designs carry matching pair markers so Wizard's syncDraftDesignPairs
    // ALWAYS recognizes them as 1 paired listing (light shirts -> ver sang, dark shirts -> ver toi)
    let resolvedPairBaseName: string | null = null;
    if (item.darkDesignId && item.darkDesign) {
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

      if (initialPairing.pairs.length === 0 || parsedLight?.type !== "LIGHT" || parsedDark?.type !== "DARK") {
        lightName = `${rootName}_ver sang`;
        darkName = `${rootName}_ver toi`;
        await Promise.all([
          prisma.design.update({ where: { id: item.designId }, data: { name: lightName } }),
          prisma.design.update({ where: { id: item.darkDesignId }, data: { name: darkName } }),
        ]);
      }

      const finalPairing = pairDesigns([
        { id: item.designId, name: lightName },
        { id: item.darkDesignId, name: darkName },
      ]);
      resolvedPairBaseName = finalPairing.pairs[0]?.baseName ?? `${rootName} ver`;
    }

    const draft = await prisma.wizardDraft.create({
      data: {
        tenantId: session.tenantId,
        storeId: item.storeId,
        designId: item.designId,
        templateId: item.templateId ?? tpl?.id ?? null,
        enabledColorIds,
        enabledSizes: tpl?.enabledSizes ?? [],
        enabledSizesByColor: (tpl?.enabledSizesByColor ?? undefined) as object | undefined,
        placementOverride: (tpl?.defaultPlacement ?? undefined) as object | undefined,
        priceBySizeOverride: (tpl?.priceBySizeDefault ?? undefined) as object | undefined,
        mockupSourceMode: "AUTO",
        currentStep: 5,
        status: "DRAFT",
        aiContent: {
          ...aiContentPayload,
          blockPrintifyMockups: item.blockPrintifyMockups,
          source: "auto_queue",
          sheetRowKey: item.sheetRowKey,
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

    // When both ver_sang and ver_toi exist, pair them just like Wizard so light/dark shirts get their matching artwork
    if (item.darkDesignId) {
      const lightRow = draft.draftDesigns.find((d) => d.designId === item.designId);
      const darkRow = draft.draftDesigns.find((d) => d.designId === item.darkDesignId);
      if (lightRow && darkRow) {
        const baseName =
          resolvedPairBaseName ||
          item.design.name.replace(/[\s_-]*ver[\s_-]*s[aá]ng$/i, "").trim() ||
          item.title;
        await prisma.wizardDraftDesignPair.create({
          data: {
            draftId: draft.id,
            baseName,
            lightDraftDesignId: lightRow.id,
            darkDraftDesignId: darkRow.id,
            sortOrder: 0,
            enabledColorIds,
            aiContent: aiContentPayload,
          },
        });
      }
    }

    await prisma.autoQueueItem.update({
      where: { id: item.id },
      data: {
        status: "APPROVED",
        wizardDraftId: draft.id,
        approvedAt: new Date(),
      },
    });
    createdDraftIds.push(draft.id);

    // Sync status back to Lark Base ("Cần list" -> "Đã list") when linked
    const creds = await resolveAutoQueueCredentials(session.tenantId).catch(() => null);
    const larkAppId = creds?.larkAppId;
    const larkAppSecret = creds?.larkAppSecret;
    if (item.larkRecordId && config.larkWikiToken && config.larkTableId && larkAppId && larkAppSecret) {
      await markLarkRecordListed({
        wikiToken: config.larkWikiToken,
        tableId: config.larkTableId,
        recordId: item.larkRecordId,
        appId: larkAppId,
        appSecret: larkAppSecret,
      }).catch((err) => {
        console.warn("[AutoQueue] Lark status write-back failed:", err);
      });
    }
  }

  const reqInfo = getRequestInfo(request);
  await logAudit({
    tenantId: session.tenantId,
    actorUserId: session.id,
    action: "auto_queue.batch_approve",
    resourceType: "store",
    resourceId: storeId,
    metadata: { count: createdDraftIds.length, draftIds: createdDraftIds },
    ...reqInfo,
  });

  return NextResponse.json({
    approvedCount: createdDraftIds.length,
    draftIds: createdDraftIds,
  });
}
