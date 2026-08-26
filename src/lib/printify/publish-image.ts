import { getStorage } from "../storage/local-disk";
import type { StorageProvider } from "../storage/types";
import { normalizePrintifyArtwork } from "./artwork-normalizer";
import type { PrintifyClient } from "./client";
import { ensurePrintifyImage } from "./product";

export const PRINTIFY_ASSET_VERSION = 1;

export interface ResolvedPrintifyImage {
  imageId: string;
  assetVersion: typeof PRINTIFY_ASSET_VERSION;
  normalizedStoragePath: string;
  reused: boolean;
}

export interface EnsureVersionedPrintifyImageInput {
  client: PrintifyClient;
  designId: string;
  designStoragePath: string;
  cachedImageId?: string | null;
  cachedAssetVersion?: number | null;
  storage?: StorageProvider;
  publicBaseUrl?: string | null;
}

export async function ensureVersionedPrintifyImage(
  input: EnsureVersionedPrintifyImageInput,
): Promise<ResolvedPrintifyImage> {
  const normalizedStoragePath = `printify/normalized/v${PRINTIFY_ASSET_VERSION}/${input.designId}.v${PRINTIFY_ASSET_VERSION}.png`;

  if (input.cachedImageId && input.cachedAssetVersion === PRINTIFY_ASSET_VERSION) {
    return {
      imageId: input.cachedImageId,
      assetVersion: PRINTIFY_ASSET_VERSION,
      normalizedStoragePath,
      reused: true,
    };
  }

  const storage = input.storage ?? getStorage();
  const source = await storage.getBuffer(input.designStoragePath);
  const normalized = await normalizePrintifyArtwork(source);
  await storage.putBuffer(normalizedStoragePath, normalized.buffer, "image/png");

  const imageId = await ensurePrintifyImage({
    client: input.client,
    designStoragePath: normalizedStoragePath,
    cachedImageId: null,
    storage,
    publicBaseUrl: input.publicBaseUrl,
  });

  return {
    imageId,
    assetVersion: PRINTIFY_ASSET_VERSION,
    normalizedStoragePath,
    reused: false,
  };
}
