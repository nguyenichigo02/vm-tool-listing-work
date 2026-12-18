import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import sharp from "sharp";
import { inferToneFromHex } from "@/lib/auto-queue/preflight";
import { isPublishDryRun } from "@/lib/config/runtime-controls";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { SHARP_OPTIONS } from "@/lib/images/probe";
import {
  buildPrintifySafePublishFlags,
  type PrintifySafePublishFlags,
} from "@/lib/listings/design-sync";
import {
  type CustomCompositeRegion,
  compositeImage,
  compositeImageOnCustomMockup,
} from "@/lib/mockup/composite";
import { normalizeCompositeRegionPx, scaleCompositeRegionToImage } from "@/lib/mockup/custom-library";
import { isOutOfBounds } from "@/lib/mockup/placement-region";
import { resolveMockupSourceBuffer } from "@/lib/mockup/source";
import { parseMockupSourceUrl } from "@/lib/mockup/source-url";
import { getMockupFrameTopDropRatio } from "@/lib/mockup/top-drop";
import { DEFAULT_PLACEMENT, type Placement } from "@/lib/placement/types";
import { getClientForStore } from "@/lib/printify/account";
import { enrichColorHex } from "@/lib/printify/color-hex";
import { ensurePrintifyImage } from "@/lib/printify/product";
import {
  buildMockupAlt,
  fetchProductVariantNodes,
  reorderPrimaryMedia,
  type ShopifyMockupImage,
  uploadProductImages,
} from "@/lib/publish/shopify";
import { ShopifyClient } from "@/lib/shopify/client";
import { getStorage } from "@/lib/storage/local-disk";

export interface ExecuteListingDesignSyncInput {
  tenantId: string;
  listingId: string;
  blockPrintifyMockups?: boolean;
  overrideDesign?: {
    id?: string | null;
    storagePath: string;
    originalFilename?: string | null;
  } | null;
  overrideDarkDesign?: {
    id?: string | null;
    storagePath: string;
    originalFilename?: string | null;
  } | null;
}

export interface ListingSyncExecutionResult {
  renderedMockupsCount: number;
  shopify: {
    synced: boolean;
    uploadedMediaCount: number;
    attachedVariantCount: number;
    deletedOldMediaCount: number;
    error?: string;
  };
  printify: {
    synced: boolean;
    uploadedImageCount: number;
    publishFlags: PrintifySafePublishFlags;
    error?: string;
  };
}

interface RenderableImageRow {
  id: string;
  sourceUrl: string;
  colorName: string;
  isDefault: boolean;
  sortOrder: number;
}

interface RenderUnit {
  draftId: string;
  placementSnapshot: unknown;
  designStoragePath: string;
  designFilename: string;
  images: RenderableImageRow[];
  draftDesignId?: string;
  tone?: "light" | "dark";
  previousPrintifyImageIds?: string[];
}

function normalizeColor(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function normalizeShopifyProductGid(shopifyProductId: string): string {
  return shopifyProductId.startsWith("gid://")
    ? shopifyProductId
    : `gid://shopify/Product/${shopifyProductId}`;
}

function coercePlacement(value: unknown): Placement {
  if (!value || typeof value !== "object") return DEFAULT_PLACEMENT;
  const p = value as Partial<Placement>;
  if (
    typeof p.xMm !== "number" ||
    typeof p.yMm !== "number" ||
    typeof p.widthMm !== "number" ||
    typeof p.heightMm !== "number"
  ) {
    return DEFAULT_PLACEMENT;
  }
  return { ...DEFAULT_PLACEMENT, ...p };
}

function coerceCustomCompositeRegion(value: unknown): CustomCompositeRegion {
  if (!value || typeof value !== "object") {
    throw new Error("Custom mockup source is missing compositeRegionPx");
  }
  const region = value as Partial<CustomCompositeRegion>;
  const x = Number(region.x);
  const y = Number(region.y);
  const width = Number(region.width);
  const height = Number(region.height);
  const rotationDeg = Number(region.rotationDeg ?? 0);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(rotationDeg)
  ) {
    throw new Error("Invalid custom mockup compositeRegionPx");
  }
  return { x, y, width, height, rotationDeg };
}

async function resolveLibraryCompositeRegionPx(
  draftId: string,
  sourceUrl: string,
): Promise<unknown> {
  const parsed = parseMockupSourceUrl(sourceUrl);
  if (parsed.kind === "library") {
    const pick = await prisma.wizardDraftMockupLibraryPick.findFirst({
      where: {
        draftId,
        templateMockupItemId: parsed.templateMockupItemId,
        colorId: parsed.colorId,
      },
      select: {
        compositeRegionPx: true,
        templateMockupItem: {
          select: {
            mockup: { select: { compositeRegionPx: true } },
          },
        },
      },
    });
    if (pick) {
      return pick.compositeRegionPx ?? pick.templateMockupItem.mockup.compositeRegionPx;
    }

    const fallbackItem = await prisma.templateMockupItem.findUnique({
      where: { id: parsed.templateMockupItemId },
      select: { mockup: { select: { compositeRegionPx: true } } },
    });
    return fallbackItem?.mockup.compositeRegionPx ?? null;
  }

  if (parsed.kind === "custom" && parsed.scope === "draft") {
    const draftMockup = await prisma.wizardDraftMockupItem.findFirst({
      where: { id: parsed.sourceId, draftId },
      select: {
        compositeRegionPx: true,
        mockup: { select: { compositeRegionPx: true } },
      },
    });
    if (draftMockup) {
      return draftMockup.compositeRegionPx ?? draftMockup.mockup.compositeRegionPx;
    }
  }

  return null;
}

/**
 * Re-render custom/composite mockups with the latest design file, replace media on Shopify,
 * and update Printify print_areas + publish flags (preserving `images: false` when blocked).
 */
export async function executeListingDesignSync(
  input: ExecuteListingDesignSyncInput,
): Promise<ListingSyncExecutionResult> {
  const blockPrintifyMockups = input.blockPrintifyMockups ?? true;
  const printifyPublishFlags = buildPrintifySafePublishFlags(blockPrintifyMockups);

  const listing = await prisma.listing.findFirst({
    where: { id: input.listingId, tenantId: input.tenantId, archivedAt: null },
    include: {
      store: {
        include: {
          credentials: true,
          colors: {
            select: { name: true, hex: true, colorGroup: true },
          },
        },
      },
      variants: {
        select: {
          id: true,
          colorName: true,
          colorHex: true,
          shopifyVariantId: true,
          printifyVariantId: true,
          sku: true,
        },
      },
      wizardDraftDesign: {
        include: {
          design: { select: { id: true, storagePath: true, originalFilename: true } },
          jobs: {
            orderBy: { createdAt: "desc" },
            take: 3,
            include: {
              images: {
                where: { included: true },
                orderBy: { sortOrder: "asc" },
              },
            },
          },
        },
      },
      wizardDraftDesignPair: {
        include: {
          lightDesign: {
            include: {
              design: { select: { id: true, storagePath: true, originalFilename: true } },
              jobs: {
                orderBy: { createdAt: "desc" },
                take: 3,
                include: {
                  images: {
                    where: { included: true },
                    orderBy: { sortOrder: "asc" },
                  },
                },
              },
            },
          },
          darkDesign: {
            include: {
              design: { select: { id: true, storagePath: true, originalFilename: true } },
              jobs: {
                orderBy: { createdAt: "desc" },
                take: 3,
                include: {
                  images: {
                    where: { included: true },
                    orderBy: { sortOrder: "asc" },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  if (!listing) {
    throw new Error("Không tìm thấy listing");
  }

  const directDesign = listing.designId
    ? await prisma.design.findFirst({
        where: { id: listing.designId, tenantId: input.tenantId },
        select: { id: true, storagePath: true, originalFilename: true },
      })
    : null;

  const colorHexByName = new Map<string, string>();
  const colorToneByName = new Map<string, "light" | "dark">();
  for (const sc of listing.store?.colors ?? []) {
    const key = normalizeColor(sc.name);
    const hex = enrichColorHex(sc.name, sc.hex);
    colorHexByName.set(key, hex);
    colorToneByName.set(key, inferToneFromHex(hex, sc.colorGroup));
  }
  for (const v of listing.variants) {
    const key = normalizeColor(v.colorName);
    const hex = enrichColorHex(v.colorName, v.colorHex);
    if (!colorHexByName.has(key)) {
      colorHexByName.set(key, hex);
    }
    if (!colorToneByName.has(key)) {
      colorToneByName.set(key, inferToneFromHex(hex, "auto"));
    }
  }

  const renderUnits: RenderUnit[] = [];
  if (listing.wizardDraftDesignPair) {
    const pair = listing.wizardDraftDesignPair;
    for (const [tone, unit] of [
      ["light", pair.lightDesign],
      ["dark", pair.darkDesign],
    ] as const) {
      const jobWithImages = unit.jobs.find((j) => j.images.length > 0) ?? unit.jobs[0];
      const toneOverride = tone === "dark" ? input.overrideDarkDesign : input.overrideDesign;
      const storagePath = toneOverride?.storagePath ?? unit.design.storagePath;
      const filename =
        toneOverride?.originalFilename ??
        unit.design.originalFilename ??
        `${unit.design.id}.png`;
      if (jobWithImages && jobWithImages.images.length > 0) {
        renderUnits.push({
          draftId: unit.draftId,
          placementSnapshot: jobWithImages.placementSnapshot,
          designStoragePath: storagePath,
          designFilename: filename,
          images: jobWithImages.images,
          draftDesignId: unit.id,
          tone,
          previousPrintifyImageIds: [
            unit.printifyPublishImageId,
            unit.printifyImageId,
          ].filter((id): id is string => Boolean(id)),
        });
      }
    }
  } else if (listing.wizardDraftDesign) {
    const unit = listing.wizardDraftDesign;
    const jobWithImages = unit.jobs.find((j) => j.images.length > 0) ?? unit.jobs[0];
    const preferDirect =
      listing.designId && listing.designId !== unit.designId && directDesign
        ? directDesign
        : unit.design;
    const storagePath = input.overrideDesign?.storagePath ?? preferDirect.storagePath;
    const filename =
      input.overrideDesign?.originalFilename ??
      preferDirect.originalFilename ??
      `${preferDirect.id}.png`;
    if (jobWithImages && jobWithImages.images.length > 0) {
      renderUnits.push({
        draftId: unit.draftId,
        placementSnapshot: jobWithImages.placementSnapshot,
        designStoragePath: storagePath,
        designFilename: filename,
        images: jobWithImages.images,
        draftDesignId: unit.id,
        previousPrintifyImageIds: [
          unit.printifyPublishImageId,
          unit.printifyImageId,
        ].filter((id): id is string => Boolean(id)),
      });
    }
  } else if (listing.wizardDraftId) {
    const fallbackJob = await prisma.mockupJob.findFirst({
      where: {
        draftId: listing.wizardDraftId,
        images: { some: { included: true } },
      },
      orderBy: { createdAt: "desc" },
      include: {
        images: {
          where: { included: true },
          orderBy: { sortOrder: "asc" },
        },
      },
    });
    const fallbackStorage = input.overrideDesign?.storagePath ?? directDesign?.storagePath;
    const fallbackName =
      input.overrideDesign?.originalFilename ?? directDesign?.originalFilename ?? "design.png";
    if (fallbackJob && fallbackJob.images.length > 0 && fallbackStorage) {
      renderUnits.push({
        draftId: fallbackJob.draftId,
        placementSnapshot: fallbackJob.placementSnapshot,
        designStoragePath: fallbackStorage,
        designFilename: fallbackName,
        images: fallbackJob.images,
      });
    }
  }

  // ─── Part A: Re-render included mockups onto disk ───────────────────
  const storage = getStorage();
  const timestamp = Date.now();
  const renderedMockups: Array<{
    image: ShopifyMockupImage;
    isDefault: boolean;
    sortOrder: number;
  }> = [];

  for (const unit of renderUnits) {
    const designBuffer = await readFile(storage.resolvePath(unit.designStoragePath));

    for (const img of unit.images) {
      const parsed = parseMockupSourceUrl(img.sourceUrl);
      const colorHex = colorHexByName.get(normalizeColor(img.colorName));
      const sourceBuffer = await resolveMockupSourceBuffer(img.sourceUrl, { colorHex });

      let outputKey: string;
      let outputPath: string;

      if (
        parsed.kind === "library" ||
        (parsed.kind === "custom" &&
          (parsed.renderMode === "COMPOSITE" || parsed.renderMode === "FINAL"))
      ) {
        const compositeRegionPx = await resolveLibraryCompositeRegionPx(unit.draftId, img.sourceUrl);
        const sourceMeta = await sharp(sourceBuffer, SHARP_OPTIONS).metadata();
        const imgW = sourceMeta.width ?? 1000;
        const imgH = sourceMeta.height ?? 1000;
        const effectiveRegion = compositeRegionPx
          ? normalizeCompositeRegionPx(compositeRegionPx)
          : null;
        const runtimeRegion = effectiveRegion
          ? scaleCompositeRegionToImage(effectiveRegion, imgW, imgH)
          : null;
        const region = coerceCustomCompositeRegion(runtimeRegion);
        if (isOutOfBounds(region, { x: 0, y: 0, width: imgW, height: imgH })) {
          throw new Error(`Custom mockup compositeRegionPx ngoài khung ảnh (${img.colorName})`);
        }

        outputKey = `custom-mockups/renders/sync-${listing.id}-${timestamp}-${img.id}.webp`;
        outputPath = storage.resolvePath(outputKey);
        await mkdir(dirname(outputPath), { recursive: true });
        const topDropRatio = getMockupFrameTopDropRatio(listing.store);
        await compositeImageOnCustomMockup(
          sourceBuffer,
          designBuffer,
          region,
          outputPath,
          { width: imgW, height: imgH },
          topDropRatio,
        );
      } else {
        outputKey = `mockups/sync-${listing.id}-${timestamp}-${img.id}.png`;
        outputPath = storage.resolvePath(outputKey);
        await mkdir(dirname(outputPath), { recursive: true });
        await compositeImage({
          mockupBuffer: sourceBuffer,
          designBuffer,
          placement: coercePlacement(unit.placementSnapshot),
          colorHex,
          outputPath,
        });
      }

      await prisma.mockupImage.update({
        where: { id: img.id },
        data: {
          compositeUrl: outputKey,
          compositeStatus: "completed",
          compositeError: null,
        },
      });

      renderedMockups.push({
        image: {
          kind: "local",
          path: outputPath,
          colorName: img.colorName,
          alt: buildMockupAlt(listing.title, img.colorName),
        },
        isDefault: img.isDefault,
        sortOrder: img.sortOrder,
      });
    }
  }

  renderedMockups.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.sortOrder - b.sortOrder;
  });

  const result: ListingSyncExecutionResult = {
    renderedMockupsCount: renderedMockups.length,
    shopify: {
      synced: false,
      uploadedMediaCount: 0,
      attachedVariantCount: 0,
      deletedOldMediaCount: 0,
    },
    printify: {
      synced: false,
      uploadedImageCount: 0,
      publishFlags: printifyPublishFlags,
    },
  };

  if (isPublishDryRun()) {
    result.shopify.synced = Boolean(listing.shopifyProductId);
    result.printify.synced = Boolean(listing.printifyProductId);
    return result;
  }

  // ─── Part B: Replace Shopify Media ──────────────────────────────────
  if (listing.shopifyProductId) {
    try {
      const store = listing.store;
      if (!store?.credentials?.shopifyTokenEncrypted) {
        throw new Error("Store chưa kết nối Shopify hoặc thiếu token");
      }
      if (renderedMockups.length === 0) {
        throw new Error("Không tìm thấy mockup gốc trong job để render lại ảnh mới");
      }

      const accessToken = decrypt(store.credentials.shopifyTokenEncrypted);
      const shopifyClient = new ShopifyClient(store.shopifyDomain, accessToken);
      const productGid = normalizeShopifyProductGid(listing.shopifyProductId);

      // 1. Capture existing media IDs before adding new ones
      const existingMediaQuery = `
        query ExistingProductMedia($id: ID!) {
          product(id: $id) {
            id
            media(first: 100) {
              nodes { id }
            }
          }
        }
      `;
      const existingMediaData = (await shopifyClient.graphql(existingMediaQuery, {
        id: productGid,
      })) as {
        product: { media: { nodes: Array<{ id: string }> } } | null;
      };
      if (!existingMediaData.product) {
        throw new Error(`Không tìm thấy sản phẩm Shopify ${productGid}`);
      }
      const oldMediaIds = existingMediaData.product.media.nodes.map((n) => n.id);

      // 2. Upload new re-rendered mockups
      const uploadedMedia = await uploadProductImages(
        shopifyClient,
        productGid,
        renderedMockups.map((item) => item.image),
      );
      result.shopify.uploadedMediaCount = uploadedMedia.length;

      const mediaIdByColor = new Map<string, string>();
      for (const item of uploadedMedia) {
        const norm = normalizeColor(item.colorName);
        if (norm && !mediaIdByColor.has(norm)) {
          mediaIdByColor.set(norm, item.mediaId);
        }
      }

      // 3. Attach new mediaId to Shopify variants by color
      const variantNodes = await fetchProductVariantNodes(shopifyClient, productGid);
      const dbColorBySku = new Map<string, string>();
      const dbColorByVariantGid = new Map<string, string>();
      for (const v of listing.variants) {
        if (v.sku) dbColorBySku.set(v.sku.trim(), v.colorName);
        if (v.shopifyVariantId) dbColorByVariantGid.set(v.shopifyVariantId, v.colorName);
      }

      const variantUpdates: Array<{ id: string; mediaId: string }> = [];
      const fallbackMediaId = uploadedMedia[0]?.mediaId ?? null;

      for (const node of variantNodes) {
        const optionColor =
          node.selectedOptions.find((opt) => /color|màu/i.test(opt.name))?.value ??
          node.selectedOptions[0]?.value;
        const resolvedColor =
          optionColor ||
          dbColorByVariantGid.get(node.id) ||
          (node.sku ? dbColorBySku.get(node.sku.trim()) : undefined);
        const targetMediaId =
          (resolvedColor ? mediaIdByColor.get(normalizeColor(resolvedColor)) : undefined) ??
          fallbackMediaId;
        if (targetMediaId) {
          variantUpdates.push({ id: node.id, mediaId: targetMediaId });
        }
      }

      const bulkUpdateMutation = `
        mutation AttachSyncedVariantMedia($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) {
            userErrors { field message }
          }
        }
      `;
      for (let i = 0; i < variantUpdates.length; i += 100) {
        const chunk = variantUpdates.slice(i, i + 100);
        const bulkRes = (await shopifyClient.graphql(bulkUpdateMutation, {
          productId: productGid,
          variants: chunk,
        })) as {
          productVariantsBulkUpdate: { userErrors: Array<{ field?: string[] | null; message: string }> };
        };
        if (bulkRes.productVariantsBulkUpdate.userErrors.length > 0) {
          throw new Error(
            bulkRes.productVariantsBulkUpdate.userErrors.map((e) => e.message).join("; "),
          );
        }
      }
      result.shopify.attachedVariantCount = variantUpdates.length;

      // 4. Move primary mockup to position 0
      const primaryColor = renderedMockups.find((m) => m.isDefault)?.image.colorName;
      const primaryMediaId =
        (primaryColor ? mediaIdByColor.get(normalizeColor(primaryColor)) : undefined) ??
        uploadedMedia[0]?.mediaId;
      if (primaryMediaId) {
        await reorderPrimaryMedia(shopifyClient, productGid, primaryMediaId);
      }

      // 5. Delete old media from Shopify
      const newIdSet = new Set(uploadedMedia.map((u) => u.mediaId));
      const idsToDelete = oldMediaIds.filter((id) => !newIdSet.has(id));
      if (idsToDelete.length > 0) {
        const deleteMutation = `
          mutation DeleteOldProductMedia($productId: ID!, $mediaIds: [ID!]!) {
            productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
              deletedMediaIds
              mediaUserErrors { field message }
            }
          }
        `;
        const delRes = (await shopifyClient.graphql(deleteMutation, {
          productId: productGid,
          mediaIds: idsToDelete,
        })) as {
          productDeleteMedia: {
            deletedMediaIds: string[];
            mediaUserErrors: Array<{ field?: string[] | null; message: string }>;
          };
        };
        if (delRes.productDeleteMedia.mediaUserErrors.length > 0) {
          throw new Error(
            delRes.productDeleteMedia.mediaUserErrors.map((e) => e.message).join("; "),
          );
        }
        result.shopify.deletedOldMediaCount =
          delRes.productDeleteMedia.deletedMediaIds.length;
      }

      result.shopify.synced = true;
    } catch (err) {
      result.shopify.error = err instanceof Error ? err.message : "Shopify sync failed";
    }
  }

  // ─── Part C: Update Printify Printfiles + Republish (`images: false`) ────
  if (listing.printifyProductId && listing.storeId) {
    try {
      const { client: printifyClient, externalShopId } = await getClientForStore(listing.storeId);
      const existingProduct = await printifyClient.getProduct(
        externalShopId,
        listing.printifyProductId,
      );

      if (existingProduct.is_locked) {
        throw new Error(
          "Sản phẩm trên Printify đang bị khóa (đang xử lý publish), vui lòng thử lại sau vài giây",
        );
      }

      // Prepare design source(s) to upload to Printify
      const printifySources: Array<{
        tone: "single" | "light" | "dark";
        storagePath: string;
        draftDesignId?: string;
        previousIds: Set<string>;
      }> = [];

      if (renderUnits.length > 0) {
        for (const unit of renderUnits) {
          printifySources.push({
            tone: unit.tone ?? "single",
            storagePath: unit.designStoragePath,
            draftDesignId: unit.draftDesignId,
            previousIds: new Set(unit.previousPrintifyImageIds ?? []),
          });
        }
      } else {
        const fallbackStorage = input.overrideDesign?.storagePath ?? directDesign?.storagePath;
        if (fallbackStorage) {
          printifySources.push({
            tone: "single",
            storagePath: fallbackStorage,
            previousIds: new Set(),
          });
        }
      }

      if (printifySources.length === 0) {
        throw new Error("Không tìm thấy file design để upload sang Printify");
      }

      // Upload unique storagePaths once (URL first, base64 fallback)
      const uploadedByPath = new Map<string, string>();
      for (const src of printifySources) {
        if (uploadedByPath.has(src.storagePath)) continue;
        const uploadedId = await ensurePrintifyImage({
          client: printifyClient,
          designStoragePath: src.storagePath,
          cachedImageId: null,
        });
        uploadedByPath.set(src.storagePath, uploadedId);
        result.printify.uploadedImageCount += 1;
      }

      // Build variant_id -> tone lookup for pair fallback
      const printifyVariantToneMap = new Map<number, "light" | "dark">();
      for (const v of listing.variants) {
        const pvId = v.printifyVariantId ? Number(v.printifyVariantId) : NaN;
        if (!Number.isFinite(pvId)) continue;
        const tone = colorToneByName.get(normalizeColor(v.colorName));
        if (tone) {
          printifyVariantToneMap.set(pvId, tone);
        }
      }

      const defaultUploadedId = uploadedByPath.get(printifySources[0].storagePath)!;
      const lightSrc = printifySources.find((s) => s.tone === "light");
      const darkSrc = printifySources.find((s) => s.tone === "dark");

      const updatedPrintAreas = (existingProduct.print_areas ?? []).map((area) => {
        // Pick tone for this print_area if paired
        let areaImageId = defaultUploadedId;
        if (lightSrc && darkSrc) {
          const firstOldImgId = area.placeholders?.[0]?.images?.[0]?.id;
          if (firstOldImgId && lightSrc.previousIds.has(firstOldImgId)) {
            areaImageId = uploadedByPath.get(lightSrc.storagePath)!;
          } else if (firstOldImgId && darkSrc.previousIds.has(firstOldImgId)) {
            areaImageId = uploadedByPath.get(darkSrc.storagePath)!;
          } else {
            const firstTone = (area.variant_ids ?? [])
              .map((vid) => printifyVariantToneMap.get(vid))
              .find((t): t is "light" | "dark" => Boolean(t));
            areaImageId =
              firstTone === "dark"
                ? uploadedByPath.get(darkSrc.storagePath)!
                : uploadedByPath.get(lightSrc.storagePath)!;
          }
        }

        return {
          variant_ids: area.variant_ids ?? [],
          placeholders: (area.placeholders ?? [])
            .filter((ph) => Array.isArray(ph.images) && ph.images.length > 0)
            .map((ph) => ({
              position: ph.position,
              images: (ph.images ?? []).map((img) => ({
                id: areaImageId,
                x: typeof img.x === "number" ? img.x : 0.5,
                y: typeof img.y === "number" ? img.y : 0.5,
                scale: typeof img.scale === "number" ? img.scale : 1,
                angle: typeof img.angle === "number" ? img.angle : 0,
              })),
            })),
        };
      }).filter((area) => area.placeholders.length > 0);

      await printifyClient.updateProduct(externalShopId, listing.printifyProductId, {
        title: existingProduct.title,
        print_areas: updatedPrintAreas,
      });

      for (const src of printifySources) {
        if (!src.draftDesignId) continue;
        const uploadedId = uploadedByPath.get(src.storagePath);
        if (!uploadedId) continue;
        await prisma.wizardDraftDesign.update({
          where: { id: src.draftDesignId },
          data: { printifyPublishImageId: uploadedId },
        });
      }

      result.printify.synced = true;

      try {
        await printifyClient.publishProduct(
          externalShopId,
          listing.printifyProductId,
          printifyPublishFlags,
        );
      } catch (publishErr) {
        const msg =
          publishErr instanceof Error ? publishErr.message : "Printify republish failed";
        result.printify.error = `Đã đổi file in Printify nhưng publish lại lỗi: ${msg}`;
      }
    } catch (err) {
      result.printify.error = err instanceof Error ? err.message : "Printify sync failed";
    }
  }

  return result;
}
