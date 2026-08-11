import type { Variant } from "./types";

export type CatalogSnapshotVariant = Variant;
export type CatalogFreshness = "fresh" | "stale" | "emergency-stale";

export interface CatalogReadResult {
  variants: CatalogSnapshotVariant[];
  freshness: CatalogFreshness;
  fetchedAt: Date;
  snapshotHash: string;
}

export interface CatalogRefreshPayload {
  tenantId: string;
  blueprintId: number;
  printProviderId: number;
  includeOutOfStock: true;
  preferredAccountId: string | null;
}

export class CatalogUnavailableError extends Error {
  constructor(public readonly retryAt: Date | null) {
    super("Printify Catalog is temporarily unavailable and no cached snapshot exists.");
    this.name = "CatalogUnavailableError";
  }
}
