import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

export interface PrintifySafePublishFlags {
  title: boolean;
  description: boolean;
  images: boolean;
  variants: boolean;
  tags: boolean;
}

/**
 * When blockPrintifyMockups is true (default), Printify receives `images: false`
 * so Printify updates printfiles/variants ONLY without overwriting Shopify's custom Tool mockups.
 */
export function buildPrintifySafePublishFlags(blockPrintifyMockups = true): PrintifySafePublishFlags {
  return {
    title: false,
    description: false,
    images: !blockPrintifyMockups,
    variants: true,
    tags: false,
  };
}

/**
 * Match all active listings using a given designId — directly, via WizardDraftDesign,
 * or via either side of a WizardDraftDesignPair (light or dark variant).
 */
export function buildListingsForDesignWhere(
  tenantId: string,
  designId: string,
): Prisma.ListingWhereInput {
  return {
    tenantId,
    archivedAt: null,
    OR: [
      { designId },
      { wizardDraftDesign: { designId } },
      { wizardDraftDesignPair: { lightDesign: { designId } } },
      { wizardDraftDesignPair: { darkDesign: { designId } } },
    ],
  };
}

export interface LinkedDesignVersionSource {
  design?: { id?: string; name?: string; currentVersion: number } | null;
  wizardDraftDesign?: {
    design?: { id?: string; name?: string; currentVersion: number } | null;
  } | null;
  wizardDraftDesignPair?: {
    baseName?: string | null;
    lightDesign?: {
      design?: { id?: string; name?: string; currentVersion: number } | null;
    } | null;
    darkDesign?: {
      design?: { id?: string; name?: string; currentVersion: number } | null;
    } | null;
  } | null;
}

/**
 * Resolve the highest `currentVersion` across a listing's direct design,
 * linked WizardDraftDesign, or linked light/dark WizardDraftDesignPair.
 */
export function resolveMaxLinkedDesignVersion(source: LinkedDesignVersionSource): number | null {
  const candidates = [
    source.design?.currentVersion,
    source.wizardDraftDesign?.design?.currentVersion,
    source.wizardDraftDesignPair?.lightDesign?.design?.currentVersion,
    source.wizardDraftDesignPair?.darkDesign?.design?.currentVersion,
  ].filter((v): v is number => typeof v === "number" && Number.isFinite(v));

  if (candidates.length === 0) return null;
  return Math.max(...candidates);
}

export function isListingDesignOutdated(
  appliedDesignVersion: number,
  currentDesignVersion?: number | null,
): boolean {
  if (!currentDesignVersion) return false;
  return appliedDesignVersion < currentDesignVersion;
}

/**
 * Lazily ensures a legacy design has v1 recorded in `design_versions` before adding v2+.
 */
export async function ensureInitialDesignVersion(design: {
  id: string;
  currentVersion: number;
  storagePath: string;
  previewPath: string | null;
  width: number;
  height: number;
  dpi: number | null;
  fileSizeBytes: number;
  mimeType: string;
  ownerUserId: string;
}) {
  const existing = await prisma.designVersion.findUnique({
    where: { designId_version: { designId: design.id, version: 1 } },
    select: { id: true },
  });
  if (existing) return;

  await prisma.designVersion.create({
    data: {
      designId: design.id,
      version: 1,
      storagePath: design.storagePath,
      previewPath: design.previewPath,
      width: design.width,
      height: design.height,
      dpi: design.dpi,
      fileSizeBytes: design.fileSizeBytes,
      mimeType: design.mimeType,
      note: "Bản upload gốc",
      createdBy: design.ownerUserId,
    },
  });
}
