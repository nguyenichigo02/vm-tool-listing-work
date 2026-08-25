export type CatalogVariantFreshness = "fresh" | "stale" | "emergency-stale";

export interface CatalogVariantGroup {
  color: string;
  colorHex: string;
  printifyColorId: string;
  sizes: string[];
  variants: Array<{ id: number; title: string; options: Record<string, string> }>;
}

export interface CatalogVariantResponse {
  variantGroups: CatalogVariantGroup[];
  freshness: CatalogVariantFreshness | null;
  fetchedAt: string | null;
}

export async function readCatalogVariantResponse(
  response: Response,
): Promise<CatalogVariantResponse> {
  const payload = (await response.json()) as {
    error?: unknown;
    fetchedAt?: unknown;
    freshness?: unknown;
    variantGroups?: unknown;
  };
  if (!response.ok) {
    throw new Error(
      typeof payload.error === "string" ? payload.error : "Không tải được màu từ Printify.",
    );
  }

  const freshness = isCatalogVariantFreshness(payload.freshness) ? payload.freshness : null;
  return {
    variantGroups: Array.isArray(payload.variantGroups)
      ? (payload.variantGroups as CatalogVariantGroup[])
      : [],
    freshness,
    fetchedAt: typeof payload.fetchedAt === "string" ? payload.fetchedAt : null,
  };
}

function isCatalogVariantFreshness(value: unknown): value is CatalogVariantFreshness {
  return value === "fresh" || value === "stale" || value === "emergency-stale";
}
