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

export class CatalogVariantRefreshPendingError extends Error {
  constructor(
    message: string,
    public readonly retryAfterMs: number,
    public readonly retryAt: string | null,
  ) {
    super(message);
    this.name = "CatalogVariantRefreshPendingError";
  }
}

export async function readCatalogVariantResponse(
  response: Response,
): Promise<CatalogVariantResponse> {
  const payload = (await response.json()) as {
    code?: unknown;
    error?: unknown;
    fetchedAt?: unknown;
    freshness?: unknown;
    retryAt?: unknown;
    retryable?: unknown;
    variantGroups?: unknown;
  };
  if (!response.ok) {
    const message =
      typeof payload.error === "string" ? payload.error : "Không tải được màu từ Printify.";
    if (
      response.status === 503 &&
      payload.code === "PRINTIFY_CATALOG_REFRESH_PENDING" &&
      payload.retryable === true
    ) {
      const retryAt = typeof payload.retryAt === "string" ? payload.retryAt : null;
      throw new CatalogVariantRefreshPendingError(
        message,
        readCatalogRetryAfterMs(response.headers.get("Retry-After"), retryAt),
        retryAt,
      );
    }
    throw new Error(message);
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

export function readCatalogRetryAfterMs(header: string | null, retryAt: string | null): number {
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1_000, seconds * 1_000);

  const retryTimestamp = retryAt ? Date.parse(retryAt) : Number.NaN;
  if (Number.isFinite(retryTimestamp)) {
    return Math.max(1_000, retryTimestamp - Date.now());
  }
  return 30_000;
}

function isCatalogVariantFreshness(value: unknown): value is CatalogVariantFreshness {
  return value === "fresh" || value === "stale" || value === "emergency-stale";
}
