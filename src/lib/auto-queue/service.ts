import { prisma } from "@/lib/db";
import {
  type ColorTone,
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

export async function getStoreColorToneMap(storeId: string): Promise<{
  colors: Array<{ id: string; name: string; hex: string; tone: ColorTone }>;
  toneMap: Record<string, ColorTone>;
}> {
  const rows = await prisma.storeColor.findMany({
    where: { storeId, enabled: true },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: { id: true, name: true, hex: true, colorGroup: true },
  });

  const toneMap: Record<string, ColorTone> = {};
  const colors = rows.map((row) => {
    const tone = inferToneFromHex(row.hex, row.colorGroup);
    toneMap[row.name] = tone;
    return { id: row.id, name: row.name, hex: row.hex, tone };
  });

  return { colors, toneMap };
}

export function extractDarkPairBase(name: string): { mode: "light" | "dark" | null; base: string } {
  const lightMatch = name.match(/^ver\s*sang[_\-\s]+(.+)$/i);
  if (lightMatch) return { mode: "light", base: lightMatch[1].trim().toLowerCase() };
  const darkMatch = name.match(/^ver\s*toi[_\-\s]+(.+)$/i);
  if (darkMatch) return { mode: "dark", base: darkMatch[1].trim().toLowerCase() };
  return { mode: null, base: name.trim().toLowerCase() };
}
