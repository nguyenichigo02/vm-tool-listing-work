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
} from "@/lib/auto-queue/service";
import { prisma } from "@/lib/db";

const batchSchema = z.object({
  storeId: z.string().min(1),
  action: z.enum(["approve", "reject", "update_colors"]),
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

  const [config, { colors: storeColors, toneMap }] = await Promise.all([
    getOrCreateAutoQueueConfig(session.tenantId, storeId),
    getStoreColorToneMap(storeId),
  ]);

  if (action === "update_colors") {
    if (!colorMode || !colors?.length) {
      return NextResponse.json({ error: "colorMode and colors are required" }, { status: 400 });
    }
    const editable = items.filter((i) => i.status !== "APPROVED" && i.status !== "REJECTED");
    const maxColors = computeMaxColorsForSizes(8);
    let updatedCount = 0;

    for (const item of editable) {
      const nextColors = applyBatchColorChange(item.selectedColors, colors, colorMode, maxColors);
      const preflight = evaluatePreflightGates({
        title: item.title,
        dpi: item.design.dpi,
        minDpi: config.minDpi,
        selectedColors: nextColors,
        colorToneMap: toneMap,
        hasDarkPair: false,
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

  const colorIdByName = new Map(storeColors.map((c) => [c.name, c.id]));
  const createdDraftIds: string[] = [];

  for (const item of readyItems) {
    const enabledColorIds = item.selectedColors
      .map((name) => colorIdByName.get(name))
      .filter((cid): cid is string => Boolean(cid));

    const draft = await prisma.wizardDraft.create({
      data: {
        tenantId: session.tenantId,
        storeId: item.storeId,
        designId: item.designId,
        templateId: item.templateId,
        enabledColorIds,
        currentStep: 5,
        status: "DRAFT",
        aiContent: {
          title: item.title,
          description: item.descriptionHtml,
          tags: item.tags,
          collections: item.collections,
          altText: item.altText,
          blockPrintifyMockups: item.blockPrintifyMockups,
          source: "auto_queue",
          sheetRowKey: item.sheetRowKey,
        },
        draftDesigns: {
          create: {
            designId: item.designId,
            sortOrder: 0,
            aiContent: {
              title: item.title,
              description: item.descriptionHtml,
              tags: item.tags,
              collections: item.collections,
              altText: item.altText,
            },
          },
        },
      },
      select: { id: true },
    });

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
