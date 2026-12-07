import { NextResponse } from "next/server";
import { z } from "zod";
import { requireFeature } from "@/lib/auth/guards";
import {
  computeMaxColorsForSizes,
  evaluatePreflightGates,
  filterDarkColors,
  filterLightColors,
  sanitizeTrademarkTitle,
} from "@/lib/auto-queue/preflight";
import {
  extractDarkPairBase,
  getOrCreateAutoQueueConfig,
  getStoreColorToneMap,
} from "@/lib/auto-queue/service";
import { formatDescriptionHtml } from "@/lib/content/description-html";
import { prisma } from "@/lib/db";

const patchItemSchema = z.object({
  action: z
    .enum([
      "update",
      "fix_trademark",
      "fix_light_colors",
      "ignore_warning",
      "recheck",
      "reject",
      "restore",
    ])
    .default("update"),
  title: z.string().min(1).max(255).optional(),
  descriptionHtml: z.string().max(12000).optional(),
  tags: z.array(z.string().min(1).max(60)).max(25).optional(),
  collections: z.array(z.string().min(1).max(100)).max(15).optional(),
  altText: z.string().max(512).optional(),
  retailPriceUsd: z.number().positive().max(1000).optional(),
  selectedColors: z.array(z.string().min(1)).min(1).max(24).optional(),
});

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { session, response } = await requireFeature("wizard");
  if (response) return response;

  const { id } = await params;
  const body = await request.json().catch(() => null);
  const parsed = patchItemSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const item = await prisma.autoQueueItem.findFirst({
    where: { id, tenantId: session.tenantId },
    include: {
      design: { select: { id: true, name: true, dpi: true } },
    },
  });
  if (!item) {
    return NextResponse.json({ error: "Queue item not found" }, { status: 404 });
  }
  if (item.status === "APPROVED") {
    return NextResponse.json({ error: "Item already approved" }, { status: 409 });
  }

  const {
    action,
    title,
    descriptionHtml,
    tags,
    collections,
    altText,
    retailPriceUsd,
    selectedColors,
  } = parsed.data;

  if (action === "reject") {
    const updated = await prisma.autoQueueItem.update({
      where: { id: item.id },
      data: { status: "REJECTED" },
      include: {
        design: {
          select: {
            id: true,
            name: true,
            previewPath: true,
            storagePath: true,
            width: true,
            height: true,
            dpi: true,
          },
        },
        darkDesign: {
          select: {
            id: true,
            name: true,
            previewPath: true,
            storagePath: true,
            width: true,
            height: true,
            dpi: true,
          },
        },
      },
    });
    return NextResponse.json({
      ...updated,
      approvedAt: updated.approvedAt?.toISOString() ?? null,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    });
  }

  const [config, { colors: storeColors, toneMap }, template] = await Promise.all([
    getOrCreateAutoQueueConfig(session.tenantId, item.storeId),
    getStoreColorToneMap(item.storeId, session.tenantId, item.templateId),
    item.templateId
      ? prisma.storeMockupTemplate.findFirst({
          where: { id: item.templateId, storeId: item.storeId },
          select: { enabledSizes: true },
        })
      : Promise.resolve(null),
  ]);

  const maxColors = computeMaxColorsForSizes(template?.enabledSizes.length || 8);
  let nextTitle = title ?? item.title;
  const nextPrice = retailPriceUsd ?? item.retailPriceUsd;
  let nextColors = (selectedColors ?? item.selectedColors).slice(0, maxColors);

  const isDarkOnly = !item.darkDesignId && extractDarkPairBase(item.design.name).mode === "dark";

  if (action === "fix_trademark" && item.flaggedKeyword) {
    nextTitle = sanitizeTrademarkTitle(nextTitle, item.flaggedKeyword) || item.design.name;
  } else if (action === "fix_light_colors") {
    nextColors = isDarkOnly
      ? filterDarkColors(
          nextColors,
          toneMap,
          storeColors.map((c) => c.name),
        )
      : filterLightColors(
          nextColors,
          toneMap,
          storeColors.map((c) => c.name),
        );
  }

  const prevGates = (item.gates ?? {}) as Record<string, unknown>;
  const keepIgnoredWarning =
    action === "ignore_warning" || (action === "update" && prevGates.ignoredWarning === true);

  const preflight = evaluatePreflightGates({
    title: nextTitle,
    dpi: item.design.dpi,
    minDpi: config.minDpi,
    selectedColors: nextColors,
    colorToneMap: toneMap,
    hasDarkPair: Boolean(item.darkDesignId),
    isDarkOnly,
    trademarkBlacklist: config.trademarkBlacklist,
    retailPriceUsd: nextPrice,
    costPriceUsd: item.costPriceUsd,
    minMarginUsd: Number(config.minMarginUsd),
    autoTrimmed: item.autoTrimmed,
    blockPrintifyMockups: item.blockPrintifyMockups,
  });

  const bypassFlagged = keepIgnoredWarning && preflight.status === "FLAGGED";
  const finalStatus = bypassFlagged ? "READY_DRAFT" : preflight.status;
  const finalGates = bypassFlagged
    ? {
        ...preflight.gates,
        dpi: preflight.gates.dpi === "warn" ? "pass" : preflight.gates.dpi,
        pair: preflight.gates.pair === "warn" ? "pass" : preflight.gates.pair,
        ignoredWarning: true,
      }
    : preflight.gates;

  const updated = await prisma.autoQueueItem.update({
    where: { id: item.id },
    data: {
      title: nextTitle,
      descriptionHtml:
        descriptionHtml !== undefined ? formatDescriptionHtml(descriptionHtml) : item.descriptionHtml,
      tags: tags ?? item.tags,
      collections: collections ?? item.collections,
      altText: altText !== undefined ? altText.trim() : item.altText,
      retailPriceUsd: nextPrice,
      selectedColors: nextColors,
      status: finalStatus,
      gates: finalGates as unknown as object,
      issueType: bypassFlagged ? null : preflight.issueType,
      flaggedKeyword: bypassFlagged ? null : preflight.flaggedKeyword,
      issueMessage: bypassFlagged ? null : preflight.issueMessage,
    },
    include: {
      design: {
        select: {
          id: true,
          name: true,
          previewPath: true,
          storagePath: true,
          width: true,
          height: true,
          dpi: true,
        },
      },
      darkDesign: {
        select: {
          id: true,
          name: true,
          previewPath: true,
          storagePath: true,
          width: true,
          height: true,
          dpi: true,
        },
      },
    },
  });

  return NextResponse.json({
    ...updated,
    approvedAt: updated.approvedAt?.toISOString() ?? null,
    createdAt: updated.createdAt.toISOString(),
    updatedAt: updated.updatedAt.toISOString(),
  });
}
