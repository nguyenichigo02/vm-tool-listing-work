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
