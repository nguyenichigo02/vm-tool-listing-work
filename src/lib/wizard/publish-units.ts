export interface WizardDraftDesignLike {
  id: string;
  designId?: string | null;
  enabledColorIds?: string[] | null;
  aiContent?: unknown | null;
  design?: {
    id?: string | null;
    name?: string | null;
  } | null;
}

export interface WizardDesignPairLike {
  id: string;
  baseName?: string | null;
  lightDraftDesignId: string;
  darkDraftDesignId: string;
  enabledColorIds?: string[] | null;
  aiContent?: unknown | null;
}

export type WizardPublishUnit<TDesign extends WizardDraftDesignLike = WizardDraftDesignLike> =
  | {
      type: "PAIR";
      id: string;
      label: string;
      enabledColorIds: string[];
      pair: WizardDesignPairLike;
      draftDesigns: TDesign[];
    }
  | {
      type: "DESIGN";
      id: string;
      label: string;
      enabledColorIds: string[];
      draftDesign: TDesign;
      draftDesigns: TDesign[];
    };

function uniqueColorIds(colorIds: readonly string[] | null | undefined): string[] {
  return [...new Set((colorIds ?? []).filter((colorId) => typeof colorId === "string" && colorId))];
}

export function getWizardPublishUnits<TDesign extends WizardDraftDesignLike>(
  draftDesigns: readonly TDesign[] | null | undefined,
  designPairs: readonly WizardDesignPairLike[] | null | undefined,
  fallbackColorIds?: readonly string[] | null,
): WizardPublishUnit<TDesign>[] {
  const designs = draftDesigns ?? [];
  const designById = new Map(designs.map((design) => [design.id, design]));
  const units: WizardPublishUnit<TDesign>[] = [];

  for (const pair of designPairs ?? []) {
    const lightDesign = designById.get(pair.lightDraftDesignId);
    const darkDesign = designById.get(pair.darkDraftDesignId);
    if (!lightDesign || !darkDesign) continue;
    units.push({
      type: "PAIR",
      id: pair.id,
      label: pair.baseName?.trim() || "Design pair",
      enabledColorIds: uniqueColorIds(pair.enabledColorIds ?? fallbackColorIds),
      pair,
      draftDesigns: [lightDesign, darkDesign],
    });
  }

  for (const draftDesign of getIndependentDraftDesigns(designs, designPairs)) {
    units.push({
      type: "DESIGN",
      id: draftDesign.id,
      label: draftDesign.design?.name?.trim() || "Design",
      enabledColorIds: uniqueColorIds(draftDesign.enabledColorIds ?? fallbackColorIds),
      draftDesign,
      draftDesigns: [draftDesign],
    });
  }

  return units;
}

export function getPublishUnitForDraftDesign<TDesign extends WizardDraftDesignLike>(
  draftDesignId: string,
  draftDesigns: readonly TDesign[] | null | undefined,
  designPairs: readonly WizardDesignPairLike[] | null | undefined,
  fallbackColorIds?: readonly string[] | null,
): WizardPublishUnit<TDesign> | null {
  return (
    getWizardPublishUnits(draftDesigns, designPairs, fallbackColorIds).find((unit) =>
      unit.draftDesigns.some((design) => design.id === draftDesignId),
    ) ?? null
  );
}

export function getPublishUnitColorUnion(
  draftDesigns: readonly WizardDraftDesignLike[] | null | undefined,
  designPairs: readonly WizardDesignPairLike[] | null | undefined,
  fallbackColorIds?: readonly string[] | null,
): string[] {
  return uniqueColorIds(
    getWizardPublishUnits(draftDesigns, designPairs, fallbackColorIds).flatMap(
      (unit) => unit.enabledColorIds,
    ),
  );
}

export function getPairedDraftDesignIds(
  designPairs: readonly WizardDesignPairLike[] | null | undefined,
): Set<string> {
  return new Set(
    (designPairs ?? []).flatMap((pair) => [pair.lightDraftDesignId, pair.darkDraftDesignId]),
  );
}

export function getIndependentDraftDesigns<T extends WizardDraftDesignLike>(
  draftDesigns: readonly T[] | null | undefined,
  designPairs: readonly WizardDesignPairLike[] | null | undefined,
): T[] {
  const pairedIds = getPairedDraftDesignIds(designPairs);
  return (draftDesigns ?? []).filter((draftDesign) => !pairedIds.has(draftDesign.id));
}

export function formatListingSummaryLabel(pairCount: number, independentCount: number): string {
  const total = pairCount + independentCount;
  const parts: string[] = [];
  if (pairCount > 0) parts.push(`${pairCount} cặp`);
  if (independentCount > 0) parts.push(`${independentCount} đơn`);
  return `${total} listings (${parts.join(", ")})`;
}

export function formatContentChecklistLabel(pairCount: number, independentCount: number): string {
  const parts: string[] = [];
  if (pairCount > 0) parts.push(`${pairCount} cặp`);
  if (independentCount > 0) parts.push(`${independentCount} đơn`);
  return parts.length > 0 ? `Nội dung đầy đủ cho ${parts.join(" + ")}` : "Nội dung đầy đủ (title)";
}

export function hasAiTitle(content: unknown): boolean {
  if (!content || typeof content !== "object") return false;
  const title = (content as { title?: unknown }).title;
  return typeof title === "string" && title.trim().length > 0;
}
