import { prisma } from "@/lib/db";
import { classifyColorHex } from "@/lib/designs/color-classifier";
import {
  loadColorGroupOverrideMap,
  resolveEffectiveColorGroupValue,
} from "@/lib/designs/color-group-overrides";
import { enrichColorHex } from "@/lib/printify/color-hex";
import {
  type ColorTone,
  computeMaxColorsForSizes,
  DEFAULT_TRADEMARK_BLACKLIST,
  inferToneFromHex,
} from "./preflight";

export async function getOrCreateAutoQueueConfig(tenantId: string, storeId: string) {
  const existing = await prisma.autoQueueConfig.findUnique({
    where: { tenantId_storeId: { tenantId, storeId } },
  });
  if (existing) return existing;

  const defaultTemplate = await prisma.storeMockupTemplate.findFirst({
    where: { storeId },
    orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
    select: { id: true },
  });

  return prisma.autoQueueConfig.create({
    data: {
      tenantId,
      storeId,
      defaultTemplateId: defaultTemplate?.id ?? null,
      trademarkBlacklist: DEFAULT_TRADEMARK_BLACKLIST,
    },
  });
}

function resolveWizardColorTone(
  name: string,
  hex: string,
  storeColorGroup: string | null,
  globalOverrides: Map<string, ColorTone>,
): ColorTone {
  const effective = resolveEffectiveColorGroupValue({
    colorName: name,
    storeColorGroup,
    globalOverrides,
  });
  if (effective === "light" || effective === "dark") return effective;
  try {
    return classifyColorHex(hex);
  } catch {
    return inferToneFromHex(hex, storeColorGroup);
  }
}

export async function getStoreColorToneMap(
  storeId: string,
  tenantId?: string,
  templateId?: string | null,
): Promise<{
  colors: Array<{ id: string; name: string; hex: string; tone: ColorTone }>;
  allStoreColors: Array<{ id: string; name: string; hex: string; tone: ColorTone }>;
  toneMap: Record<string, ColorTone>;
}> {
  const [rows, globalOverrides, templateColors] = await Promise.all([
    prisma.storeColor.findMany({
      where: { storeId, enabled: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, name: true, hex: true, colorGroup: true },
    }),
    tenantId ? loadColorGroupOverrideMap(tenantId) : Promise.resolve(new Map<string, ColorTone>()),
    templateId
      ? prisma.templateColor.findMany({
          where: { templateId, color: { enabled: true } },
          orderBy: { sortOrder: "asc" },
          select: { color: { select: { id: true, name: true, hex: true, colorGroup: true } } },
        })
      : Promise.resolve([]),
  ]);

  const toneMap: Record<string, ColorTone> = {};
  const allStoreColors = rows.map((row) => {
    const hex = enrichColorHex(row.name, row.hex);
    const tone = resolveWizardColorTone(row.name, hex, row.colorGroup, globalOverrides);
    toneMap[row.name] = tone;
    return { id: row.id, name: row.name, hex, tone };
  });

  const colors =
    templateColors.length > 0
      ? templateColors.map((entry) => {
          const hex = enrichColorHex(entry.color.name, entry.color.hex);
          const tone = resolveWizardColorTone(
            entry.color.name,
            hex,
            entry.color.colorGroup,
            globalOverrides,
          );
          toneMap[entry.color.name] = tone;
          return { id: entry.color.id, name: entry.color.name, hex, tone };
        })
      : allStoreColors;

  return { colors, allStoreColors, toneMap };
}

export function estimateTemplateBaseCostUsd(
  templateName?: string | null,
  blueprintTitle?: string | null,
): number {
  const combined = `${templateName ?? ""} ${blueprintTitle ?? ""}`.toLowerCase();
  if (/hoodie/.test(combined)) return 21.5;
  if (/sweatshirt|crewneck/.test(combined)) return 17.5;
  if (/comfort\s*colors|1717|garment[-\s]*dyed/.test(combined)) return 13.5;
  if (/long\s*sleeve/.test(combined)) return 13.0;
  if (/v[-\s]*neck/.test(combined)) return 10.5;
  return 9.04;
}

export async function getTemplateWizardDefaults(storeId: string, templateId?: string | null) {
  const template = templateId
    ? await prisma.storeMockupTemplate.findFirst({
        where: { id: templateId, storeId },
        select: {
          id: true,
          name: true,
          blueprintTitle: true,
          enabledSizes: true,
          enabledSizesByColor: true,
          defaultPlacement: true,
          basePriceUsd: true,
          priceBySizeDefault: true,
          defaultTags: true,
          defaultCollections: true,
          defaultMockupSource: true,
          colors: {
            where: { color: { enabled: true } },
            orderBy: { sortOrder: "asc" },
            select: { color: { select: { id: true, name: true } } },
          },
        },
      })
    : await prisma.storeMockupTemplate.findFirst({
        where: { storeId },
        orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
        select: {
          id: true,
          name: true,
          blueprintTitle: true,
          enabledSizes: true,
          enabledSizesByColor: true,
          defaultPlacement: true,
          basePriceUsd: true,
          priceBySizeDefault: true,
          defaultTags: true,
          defaultCollections: true,
          defaultMockupSource: true,
          colors: {
            where: { color: { enabled: true } },
            orderBy: { sortOrder: "asc" },
            select: { color: { select: { id: true, name: true } } },
          },
        },
      });

  const maxColors = computeMaxColorsForSizes(template?.enabledSizes.length || 8);
  const templateColorNames = (template?.colors ?? [])
    .map((entry) => entry.color.name)
    .slice(0, maxColors);

  return {
    template,
    maxColors,
    templateColorNames,
    defaultTags: template?.defaultTags ?? [],
    defaultCollections: template?.defaultCollections ?? [],
    basePriceUsd: template?.basePriceUsd ? Number(template.basePriceUsd) : null,
    estimatedCostUsd: estimateTemplateBaseCostUsd(template?.name, template?.blueprintTitle),
  };
}

export function extractDarkPairBase(name: string): {
  mode: "light" | "dark" | null;
  base: string;
  displayName: string;
} {
  const withoutExt = name.replace(/\.(?:png|jpe?g|webp)$/i, "").trim();
  const normalized = withoutExt.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

  const prefixPatterns: Array<{ mode: "light" | "dark"; re: RegExp }> = [
    { mode: "light", re: /^ver[\s_-]*sang[\s_-]+(.+)$/i },
    { mode: "dark", re: /^ver[\s_-]*toi[\s_-]+(.+)$/i },
  ];
  for (const { mode, re } of prefixPatterns) {
    const match = normalized.match(re);
    if (match?.[1]) {
      const displayName = withoutExt
        .slice(withoutExt.length - match[1].length)
        .replace(/^[\s_-]+|[\s_-]+$/g, "")
        .replace(/\s+/g, " ")
        .trim();
      const cleanDisplay = displayName || match[1].replace(/\s+/g, " ").trim();
      return {
        mode,
        base: cleanDisplay
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .trim(),
        displayName: cleanDisplay,
      };
    }
  }

  const suffixPatterns: Array<{ mode: "light" | "dark"; re: RegExp }> = [
    { mode: "light", re: /^(.+?)[\s_-]+ver[\s_-]*sang$/i },
    { mode: "dark", re: /^(.+?)[\s_-]+ver[\s_-]*toi$/i },
  ];
  for (const { mode, re } of suffixPatterns) {
    const match = normalized.match(re);
    if (match?.[1]) {
      const cleanDisplay = match[1]
        .replace(/^[\s_-]+|[\s_-]+$/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return {
        mode,
        base: cleanDisplay
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .trim(),
        displayName: cleanDisplay,
      };
    }
  }

  const cleanDisplay = withoutExt.replace(/\s+/g, " ").trim();
  return {
    mode: null,
    base: cleanDisplay
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim(),
    displayName: cleanDisplay,
  };
}
