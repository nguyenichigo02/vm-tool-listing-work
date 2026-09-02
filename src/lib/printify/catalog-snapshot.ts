import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { CatalogSnapshotVariant } from "./catalog-types";

export const CATALOG_FRESH_TTL_MS = 24 * 60 * 60 * 1_000;
export const CATALOG_STALE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

export type CatalogSnapshotFreshness = "fresh" | "stale" | "emergency-stale";

export interface CatalogSnapshotRead {
  variants: CatalogSnapshotVariant[];
  fetchedAt: Date;
  snapshotHash: string;
}

export function normalizeCatalogVariants(
  variants: CatalogSnapshotVariant[],
): CatalogSnapshotVariant[] {
  return variants
    .map((variant) => ({
      ...variant,
      options: Object.fromEntries(
        Object.entries(variant.options).sort(([left], [right]) => left.localeCompare(right)),
      ),
      placeholders: [...variant.placeholders]
        .map((placeholder) => ({
          ...placeholder,
          images: [...(placeholder.images ?? [])].sort((left, right) =>
            left.id.localeCompare(right.id),
          ),
        }))
        .sort((left, right) => left.position.localeCompare(right.position)),
    }))
    .sort((left, right) => left.id - right.id);
}

export function hashCatalogVariants(variants: CatalogSnapshotVariant[]): string {
  return createHash("sha256")
    .update(JSON.stringify(normalizeCatalogVariants(variants)))
    .digest("hex");
}

export function classifyCatalogSnapshot(
  fetchedAt: Date,
  now = new Date(),
): CatalogSnapshotFreshness {
  const ageMs = Math.max(0, now.getTime() - fetchedAt.getTime());
  if (ageMs <= CATALOG_FRESH_TTL_MS) return "fresh";
  if (ageMs <= CATALOG_STALE_TTL_MS) return "stale";
  return "emergency-stale";
}

export async function readCatalogSnapshot(input: {
  blueprintId: number;
  printProviderId: number;
  includeOutOfStock: boolean;
}): Promise<CatalogSnapshotRead | null> {
  const row = await prisma.printifyCatalogSnapshot.findUnique({
    where: {
      blueprintId_printProviderId_includeOutOfStock: {
        blueprintId: input.blueprintId,
        printProviderId: input.printProviderId,
        includeOutOfStock: input.includeOutOfStock,
      },
    },
  });
  if (!row) return null;

  const variants = parseSnapshotVariants(row.variants);
  if (!variants) {
    console.warn("[PrintifyCatalog] Ignoring malformed catalog snapshot:", {
      blueprintId: input.blueprintId,
      printProviderId: input.printProviderId,
    });
    return null;
  }

  return {
    variants,
    fetchedAt: row.fetchedAt,
    snapshotHash: row.snapshotHash,
  };
}

export async function replaceCatalogSnapshot(input: {
  blueprintId: number;
  printProviderId: number;
  includeOutOfStock: boolean;
  variants: CatalogSnapshotVariant[];
  sourceAccountId: string | null;
  fetchedAt?: Date;
}): Promise<CatalogSnapshotRead> {
  const variants = normalizeCatalogVariants(input.variants);
  const fetchedAt = input.fetchedAt ?? new Date();
  const snapshotHash = hashCatalogVariants(variants);
  const row = await prisma.printifyCatalogSnapshot.upsert({
    where: {
      blueprintId_printProviderId_includeOutOfStock: {
        blueprintId: input.blueprintId,
        printProviderId: input.printProviderId,
        includeOutOfStock: input.includeOutOfStock,
      },
    },
    create: {
      blueprintId: input.blueprintId,
      printProviderId: input.printProviderId,
      includeOutOfStock: input.includeOutOfStock,
      variants: variants as unknown as Prisma.InputJsonValue,
      snapshotHash,
      sourceAccountId: input.sourceAccountId,
      fetchedAt,
    },
    update: {
      variants: variants as unknown as Prisma.InputJsonValue,
      snapshotHash,
      sourceAccountId: input.sourceAccountId,
      fetchedAt,
    },
  });

  return {
    variants,
    fetchedAt: row.fetchedAt,
    snapshotHash: row.snapshotHash,
  };
}

function parseSnapshotVariants(value: unknown): CatalogSnapshotVariant[] | null {
  if (!Array.isArray(value)) return null;
  if (
    !value.every(
      (variant) =>
        isRecord(variant) &&
        typeof variant.id === "number" &&
        typeof variant.title === "string" &&
        isRecord(variant.options) &&
        Array.isArray(variant.placeholders),
    )
  ) {
    return null;
  }
  return value as CatalogSnapshotVariant[];
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
