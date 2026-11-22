import { basename } from "node:path";
import { resolvePlacementViews } from "../mockup/plan";
import { resolvePlacement } from "../placement/resolver";
import {
  DEFAULT_PRINT_AREA,
  type Placement,
  type PlacementData,
  type PrintArea,
  type ViewKey,
} from "../placement/types";
import { getStorage } from "../storage/local-disk";
import type { StorageProvider } from "../storage/types";
import {
  type PrintifyClient,
  PrintifyNotFoundError,
  type PrintifyProductImage,
  type PrintifyProductResponse,
  PrintifyValidationError,
} from "./client";
import { buildPrintifyEditorCoordinates } from "./placement-profile";
import { assertPrintifyVariantLimit } from "./variant-limit";
import {
  PrintifyPlaceholderValidationError,
  printifyPlaceholderToPrintArea,
  splitImageGroupsByColor,
  splitImageGroupsByPlaceholder,
} from "./variant-placement-groups";

const MAX_PRINTIFY_BASE64_FALLBACK_BYTES = Number(
  process.env.MAX_PRINTIFY_BASE64_FALLBACK_BYTES ?? 5 * 1024 * 1024,
);

if (
  !Number.isFinite(MAX_PRINTIFY_BASE64_FALLBACK_BYTES) ||
  MAX_PRINTIFY_BASE64_FALLBACK_BYTES <= 0
) {
  throw new Error("MAX_PRINTIFY_BASE64_FALLBACK_BYTES must be a positive number.");
}

export interface ParsedPrintifyMockupImage {
  printifyMockupId: string;
  variantIds: number[];
  viewPosition: string;
  sourceUrl: string;
  mockupType: string;
  isDefault: boolean;
  cameraLabel: string | null;
}

export interface EnsurePrintifyImageInput {
  client: PrintifyClient;
  designStoragePath: string;
  cachedImageId?: string | null;
  storage?: Pick<StorageProvider, "getBuffer">;
  publicBaseUrl?: string | null;
}

export class PrintifyMockupTimeoutError extends Error {
  constructor(productId: string, maxWaitMs: number) {
    super(`Timed out waiting for Printify mockups for product ${productId} after ${maxWaitMs}ms`);
    this.name = "PrintifyMockupTimeoutError";
  }
}

export async function ensurePrintifyImage(input: EnsurePrintifyImageInput): Promise<string> {
  if (input.cachedImageId) return input.cachedImageId;

  const storage = input.storage ?? getStorage();
  const fileName = `design_${basename(input.designStoragePath)}`;
  const publicUrl = resolvePrintifyUploadUrl({
    storagePath: input.designStoragePath,
    publicBaseUrl: input.publicBaseUrl ?? process.env.NEXT_PUBLIC_APP_URL,
  });

  if (publicUrl) {
    try {
      const uploaded = await input.client.uploadImageUrl({
        fileName,
        url: publicUrl,
      });
      return uploaded.id;
    } catch (err) {
      if (!isRemoteImageDownloadFailure(err)) {
        throw err;
      }

      console.warn("[Printify] URL image download failed, falling back to base64:", {
        storagePath: input.designStoragePath,
        publicUrl,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const fileBuffer = await storage.getBuffer(input.designStoragePath);
  if (fileBuffer.byteLength > MAX_PRINTIFY_BASE64_FALLBACK_BYTES) {
    throw new PrintifyValidationError(
      "Printify could not download the image URL and the file is too large for base64 fallback.",
      {
        status: 400,
        endpoint: "/uploads/images.json",
        method: "POST",
        responseBody: "",
        retryAfterMs: null,
        requestId: null,
      },
    );
  }

  const uploaded = await input.client.uploadImageBase64({
    fileName,
    contentsBase64: fileBuffer.toString("base64"),
  });

  return uploaded.id;
}

function isRemoteImageDownloadFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (!("status" in error) || Number((error as { status?: unknown }).status) !== 400) return false;

  const responseBody =
    "responseBody" in error ? String((error as { responseBody?: unknown }).responseBody ?? "") : "";
  try {
    const body = JSON.parse(responseBody) as { code?: unknown; errors?: { code?: unknown } };
    const code = body?.code ?? body?.errors?.code;
    return Number(code) === 10300;
  } catch {
    return false;
  }
}

export function resolvePrintifyUploadUrl(input: {
  storagePath: string;
  publicBaseUrl?: string | null;
}): string | null {
  const baseUrl = input.publicBaseUrl?.trim();
  if (!baseUrl) return null;

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return null;
  }

  if (!["http:", "https:"].includes(parsed.protocol)) return null;
  if (isLocalOrPrivateHost(parsed.hostname)) return null;

  const encodedPath = input.storagePath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  parsed.pathname = `${parsed.pathname.replace(/\/$/, "")}/api/files/${encodedPath}`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host === "::1") return true;
  if (host.endsWith(".localhost")) return true;

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;

  const octets = ipv4.slice(1).map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return true;
  }

  const [a, b] = octets;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    a === 0
  );
}

export function buildPrintifyProductPayload(input: {
  title: string;
  description: string;
  blueprintId: number;
  printProviderId: number;
  variantIds: number[];
  variants?: Array<{
    id: number;
    price: number;
    is_enabled: boolean;
    sku?: string;
    is_default?: boolean;
  }>;
  imageId: string;
  placementData: PlacementData;
  printAreaByView?: Partial<Record<ViewKey, PrintArea>>;
  tags?: string[];
  salesChannelCollections?: string[];
  imageGroups?: Array<{ imageId: string; variantIds: number[] }>;
  /** The image Printify must treat as the product's default design. */
  defaultImageId?: string | null;
  catalogVariants?: Array<{
    id: number;
    title?: string;
    options?: Record<string, string | undefined> | null;
    placeholders?: Array<{ position: string; width: number; height: number }>;
  }>;
}): Record<string, unknown> {
  const placementViews = resolvePlacementViews(input.placementData);

  function buildPlaceholders(
    imageId: string,
    nativePlaceholders?: Array<{
      view: ViewKey;
      position: string;
      width: number;
      height: number;
    }>,
  ): Array<Record<string, unknown>> {
    return placementViews.map((view) => {
      const placement = resolvePlacement(input.placementData, view);
      const nativePlaceholder = nativePlaceholders?.find(
        (placeholder) => placeholder.view === view,
      );
      const printArea = nativePlaceholder
        ? printifyPlaceholderToPrintArea(nativePlaceholder)
        : (input.printAreaByView?.[view] ?? DEFAULT_PRINT_AREA);
      const editorCoordinates = nativePlaceholder
        ? buildPrintifyEditorCoordinates({
            placement,
            nativePlaceholder,
          })
        : null;
      return {
        position: nativePlaceholder?.position ?? view,
        images: [
          {
            id: imageId,
            ...(editorCoordinates ?? mmToPrintifyCoords(placement ?? undefined, printArea)),
          },
        ],
      };
    });
  }

  // When explicit variants are provided, print_areas must reference ALL their IDs
  // (Printify requires every variant in `variants[]` to appear in `print_areas[].variant_ids`)
  const effectiveVariantIds = input.variants ? input.variants.map((v) => v.id) : input.variantIds;

  const baseImageGroups = input.imageGroups?.length
    ? input.imageGroups
    : [{ imageId: input.imageId, variantIds: effectiveVariantIds }];
  const colorAwareImageGroups =
    input.defaultImageId && baseImageGroups.length > 1
      ? splitImageGroupsByColor({
          imageGroups: baseImageGroups,
          catalogVariants: input.catalogVariants,
          defaultImageId: input.defaultImageId,
        })
      : baseImageGroups;
  const placementImageGroups = splitImageGroupsByPlaceholder({
    imageGroups: colorAwareImageGroups,
    catalogVariants: input.catalogVariants,
    views: placementViews,
  });

  // Keep color/design assignments, but isolate variants whose Printify native
  // placeholder dimensions differ so one size cannot shift every other size.
  const printAreas = placementImageGroups.map((group) => ({
    variant_ids: group.variantIds,
    placeholders: buildPlaceholders(group.imageId, group.placeholders),
  }));

  return {
    title: input.title,
    description: input.description,
    blueprint_id: input.blueprintId,
    print_provider_id: input.printProviderId,
    variants:
      input.variants ??
      input.variantIds.map((id) => ({
        id,
        price: 2000,
        is_enabled: true,
      })),
    print_areas: printAreas,
    ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
    ...(input.salesChannelCollections && input.salesChannelCollections.length > 0
      ? { sales_channel_properties: { collections: input.salesChannelCollections } }
      : {}),
  };
}

export async function createOrUpdatePrintifyProduct(input: {
  client: PrintifyClient;
  shopId: number;
  productId?: string | null;
  logContext?: {
    draftId?: string;
    listingId?: string;
    publishAttemptId?: string | null;
  };
  blueprintId: number;
  printProviderId: number;
  variantIds: number[];
  variants?: Array<{
    id: number;
    price: number;
    is_enabled: boolean;
    sku?: string;
    is_default?: boolean;
  }>;
  imageId: string;
  placementData: PlacementData;
  printAreaByView?: Partial<Record<ViewKey, PrintArea>>;
  title: string;
  description: string;
  tags?: string[];
  salesChannelCollections?: string[];
  imageGroups?: Array<{ imageId: string; variantIds: number[] }>;
  /** The image Printify must treat as the product's default design. */
  defaultImageId?: string | null;
}): Promise<{
  productId: string;
  images: ParsedPrintifyMockupImage[];
  imageGroups?: Array<{ imageId: string; variantIds: number[] }>;
}> {
  assertPrintifyVariantLimit(
    input.variants
      ? input.variants.filter((variant) => variant.is_enabled).map((variant) => variant.id)
      : input.variantIds,
  );

  // The live catalog is the source of truth for both POST and PUT. Local
  // commercial rows can retain variants that Printify has removed, so carrying
  // their IDs into variants[] or print_areas[] makes an otherwise valid publish
  // fail before product creation.
  const { variants: catalogPlacementVariants } = await input.client.getBlueprintVariants(
    input.blueprintId,
    input.printProviderId,
    { includeOutOfStock: true },
  );

  const catalogVariantIds = new Set(catalogPlacementVariants.map((variant) => variant.id));
  const selectedVariantIdsMissingFromCatalog = input.variantIds.filter(
    (variantId) => !catalogVariantIds.has(variantId),
  );
  if (selectedVariantIdsMissingFromCatalog.length > 0) {
    throw new PrintifyPlaceholderValidationError(
      `Selected Printify variants are no longer available in the live catalog: ${selectedVariantIdsMissingFromCatalog.join(", ")}.`,
    );
  }

  const enabledSet = new Set(input.variantIds);
  const providedMap = new Map((input.variants ?? []).map((variant) => [variant.id, variant]));
  const fullVariants = catalogPlacementVariants.map((variant) => {
    const provided = providedMap.get(variant.id);
    return {
      id: variant.id,
      price: provided?.price ?? 2000,
      is_enabled: provided?.is_enabled ?? enabledSet.has(variant.id),
      ...(provided?.sku ? { sku: provided.sku } : {}),
      ...(provided?.is_default ? { is_default: true } : {}),
    };
  });
  const imageGroups = reconcileImageGroupsWithLiveCatalog(
    input.imageGroups,
    catalogPlacementVariants.map((variant) => variant.id),
    fullVariants.filter((variant) => variant.is_enabled).map((variant) => variant.id),
    input.defaultImageId,
  );

  const payloadInput = {
    ...input,
    variants: fullVariants,
    imageGroups,
    catalogVariants: catalogPlacementVariants,
    defaultImageId: input.defaultImageId,
  };

  const payload = buildPrintifyProductPayload(payloadInput) as Record<string, any>;

  if (input.productId) {
    try {
      const existingProduct = await input.client.getProduct(input.shopId, input.productId);
      const existingMockupIds = (existingProduct.images ?? [])
        .map((img: any) => img.mockup_id)
        .filter(Boolean);
      if (existingMockupIds.length > 0) {
        payload.visible_mockups = existingMockupIds;
      }
    } catch (err) {
      console.warn(
        `[Printify] Failed to fetch existing product ${input.productId} for visible_mockups:`,
        err,
      );
    }
  }

  // Debug log — dump payload summary before sending to Printify
  const payloadVariants =
    (payload.variants as Array<{ id: number; is_enabled: boolean; sku?: string }>) ?? [];
  const printAreas =
    (payload.print_areas as Array<{
      variant_ids: number[];
      placeholders?: Array<{ position?: string; images?: Array<{ id?: string }> }>;
    }>) ?? [];
  const enabledCount = payloadVariants.filter((v) => v.is_enabled).length;
  const disabledCount = payloadVariants.length - enabledCount;
  const printAreaVariantIds = printAreas.flatMap((pa) => pa.variant_ids);
  const variantIdsNotInPrintArea = payloadVariants
    .map((v) => v.id)
    .filter((id) => !printAreaVariantIds.includes(id));
  const printAreaIdsNotInVariants = printAreaVariantIds.filter(
    (id) => !payloadVariants.some((v) => v.id === id),
  );

  assertPrintifyVariantLimit(
    payloadVariants.filter((variant) => variant.is_enabled).map((variant) => variant.id),
  );

  const payloadSummary = {
    shopId: input.shopId,
    requestedProductId: input.productId ?? null,
    blueprintId: payload.blueprint_id,
    printProviderId: payload.print_provider_id,
    totalVariants: payloadVariants.length,
    enabledVariants: enabledCount,
    disabledVariants: disabledCount,
    variantIds: payloadVariants.map((variant) => variant.id),
    enabledVariantIds: payloadVariants.filter((variant) => variant.is_enabled).map((v) => v.id),
    enabledSkus: payloadVariants
      .filter((variant) => variant.is_enabled && variant.sku)
      .map((variant) => ({ variantId: variant.id, sku: variant.sku })),
    printAreaCount: printAreas.length,
    printAreaVariantIdCount: printAreaVariantIds.length,
    variantIdsNotInPrintArea,
    printAreaIdsNotInVariants,
    printAreas: printAreas.map((area) => ({
      variantIds: area.variant_ids,
      placeholders: (area.placeholders ?? []).map((placeholder) => ({
        position: placeholder.position ?? null,
        imageIds: (placeholder.images ?? []).map((image) => image.id).filter(Boolean),
      })),
    })),
    visibleMockupCount: payload.visible_mockups?.length ?? 0,
    salesChannelCollectionCount: Array.isArray(
      (payload.sales_channel_properties as { collections?: unknown[] } | undefined)?.collections,
    )
      ? (payload.sales_channel_properties as { collections: unknown[] }).collections.length
      : 0,
  };
  console.log("[Printify] Product payload prepared", {
    ...input.logContext,
    ...payloadSummary,
  });

  let product: PrintifyProductResponse;
  if (input.productId) {
    const existing = await input.client.getProduct(input.shopId, input.productId).catch((err) => {
      if (err instanceof PrintifyNotFoundError) return null;
      throw err;
    });

    const existingBlueprintId = Number(existing?.blueprint_id);
    const existingProviderId = Number(existing?.print_provider_id);
    const payloadBlueprintId = Number(payload.blueprint_id);
    const payloadProviderId = Number(payload.print_provider_id);

    const existingVariantsCount = existing?.variants?.length ?? 0;
    const payloadVariantsCount = payloadVariants.length;

    let hasVariantMismatch = existingVariantsCount !== payloadVariantsCount;
    if (!hasVariantMismatch && existing?.variants) {
      const existingIds = existing.variants.map((v) => Number(v.id)).sort();
      const payloadIds = payloadVariants.map((v) => Number(v.id)).sort();
      for (let i = 0; i < existingIds.length; i++) {
        if (existingIds[i] !== payloadIds[i]) {
          hasVariantMismatch = true;
          break;
        }
      }
    }

    const isMismatch =
      !existing ||
      existingBlueprintId !== payloadBlueprintId ||
      existingProviderId !== payloadProviderId ||
      hasVariantMismatch;

    if (isMismatch) {
      console.warn(
        "[Printify] Draft product mismatch or not found. Bypassing PUT and creating new draft product.",
        {
          oldProductId: input.productId,
          existingBlueprintId: existing?.blueprint_id,
          existingPrintProviderId: existing?.print_provider_id,
          payloadBlueprintId: payload.blueprint_id,
          payloadPrintProviderId: payload.print_provider_id,
          existingVariantsCount,
          payloadVariantsCount,
          hasVariantMismatch,
          shopId: input.shopId,
        },
      );
      console.log("[Printify] Product write starting", {
        ...input.logContext,
        operation: "create",
        ...payloadSummary,
      });
      product = await input.client.createProduct(input.shopId, payload);
    } else {
      console.log("[Printify] Product write starting", {
        ...input.logContext,
        operation: "update",
        productId: input.productId,
        ...payloadSummary,
      });
      product = await input.client.updateProduct(input.shopId, input.productId, payload);
    }
  } else {
    console.log("[Printify] Product write starting", {
      ...input.logContext,
      operation: "create",
      ...payloadSummary,
    });
    product = await input.client.createProduct(input.shopId, payload);
  }

  if (input.defaultImageId && imageGroups && imageGroups.length > 1) {
    product = await repairPrintifyProductVariantAssignments({
      client: input.client,
      shopId: input.shopId,
      productId: product.id,
      basePayload: payload,
      expectedImageGroups: imageGroups,
      defaultImageId: input.defaultImageId,
    });
  }

  return {
    productId: product.id,
    images: parsePrintifyMockupImages(product.id, product.images ?? []),
    imageGroups,
  };
}

export async function getAndVerifyPrintifyProductImageGroups(input: {
  client: PrintifyClient;
  shopId: number;
  productId: string;
  expectedImageGroups: Array<{ imageId: string; variantIds: number[] }>;
}): Promise<PrintifyProductResponse> {
  const product = await input.client.getProduct(input.shopId, input.productId);
  assertPrintifyProductImageGroups(product, input.expectedImageGroups);
  return product;
}

export function assertPrintifyProductImageGroups(
  product: PrintifyProductResponse,
  expectedImageGroups: Array<{ imageId: string; variantIds: number[] }>,
): void {
  const expectedImageByVariantId = buildExpectedPrintifyImageByVariantId(
    product.id,
    expectedImageGroups,
  );
  const actualImageIdsByVariantId = collectActualPrintifyImageIdsByVariantId(
    product,
    expectedImageByVariantId,
  );

  // Printify reshuffles disabled variants into the default area on its own; they are not sold, so only enabled ones must match.
  const disabledVariantIds = new Set(
    (product.variants ?? [])
      .filter((variant) => variant.is_enabled === false)
      .map((variant) => variant.id),
  );

  for (const [variantId, expectedImageId] of expectedImageByVariantId) {
    if (disabledVariantIds.has(variantId)) continue;
    const actualImageIds = getSortedImageIds(actualImageIdsByVariantId.get(variantId));
    if (!actualImageIdsByVariantId.has(variantId)) {
      throw new PrintifyPlaceholderValidationError(
        `Cannot verify Printify product ${product.id}: variant ${variantId} is missing from print_areas.`,
      );
    }
    if (actualImageIds.length !== 1 || actualImageIds[0] !== expectedImageId) {
      throw new PrintifyPlaceholderValidationError(
        `Cannot verify Printify product ${product.id}: variant ${variantId} expected image ${expectedImageId} but Printify returned ${actualImageIds.join(", ") || "none"}.`,
      );
    }
  }
}

function buildExpectedPrintifyImageByVariantId(
  productId: string,
  expectedImageGroups: Array<{ imageId: string; variantIds: number[] }>,
): Map<number, string> {
  const expectedImageByVariantId = new Map<number, string>();
  for (const group of expectedImageGroups) {
    for (const variantId of group.variantIds) {
      if (expectedImageByVariantId.has(variantId)) {
        throw new PrintifyPlaceholderValidationError(
          `Cannot verify Printify product ${productId}: variant ${variantId} is expected in more than one image group.`,
        );
      }
      expectedImageByVariantId.set(variantId, group.imageId);
    }
  }
  return expectedImageByVariantId;
}

function collectActualPrintifyImageIdsByVariantId(
  product: PrintifyProductResponse,
  expectedImageByVariantId: Map<number, string>,
): Map<number, Set<string>> {
  // Ignore layers Printify adds itself (e.g. a neck text_layer.svg); only our uploads count.
  const ownImageIds = new Set(expectedImageByVariantId.values());
  const actualImageIdsByVariantId = new Map<number, Set<string>>();
  for (const printArea of product.print_areas ?? []) {
    const imageIds = new Set(
      (printArea.placeholders ?? [])
        .flatMap((placeholder) => placeholder.images ?? [])
        .map((image) => image.id)
        .filter((imageId) => ownImageIds.has(imageId)),
    );
    for (const variantId of printArea.variant_ids ?? []) {
      if (!expectedImageByVariantId.has(variantId)) continue;
      const accumulatedImageIds = actualImageIdsByVariantId.get(variantId) ?? new Set<string>();
      for (const imageId of imageIds) accumulatedImageIds.add(imageId);
      actualImageIdsByVariantId.set(variantId, accumulatedImageIds);
    }
  }
  return actualImageIdsByVariantId;
}

function getSortedImageIds(imageIds: Set<string> | undefined): string[] {
  return Array.from(imageIds ?? []).sort();
}

/**
 * Printify may append legacy variants that are no longer in the live catalog
 * to the final print area after product creation. If that final area is a
 * color-specific design, the Editor can stop recognizing that color as
 * specific. Move only those provider-added variants to the default area while
 * preserving every live catalog variant's existing image assignment.
 */
export async function repairPrintifyProductVariantAssignments(input: {
  client: PrintifyClient;
  shopId: number;
  productId: string;
  basePayload: Record<string, unknown>;
  expectedImageGroups: Array<{ imageId: string; variantIds: number[] }>;
  defaultImageId: string;
}): Promise<PrintifyProductResponse> {
  const product = await input.client.getProduct(input.shopId, input.productId);
  const expectedVariantIds = new Set(
    input.expectedImageGroups.flatMap((group) => group.variantIds),
  );
  const legacyVariantIds = new Set(
    (product.variants ?? [])
      .map((variant) => variant.id)
      .filter((variantId) => !expectedVariantIds.has(variantId)),
  );
  if (legacyVariantIds.size === 0 || !product.print_areas?.length) return product;

  const defaultAreaIndex = product.print_areas.findIndex((printArea) =>
    (printArea.placeholders ?? []).some((placeholder) =>
      (placeholder.images ?? []).some((image) => image.id === input.defaultImageId),
    ),
  );
  if (defaultAreaIndex < 0) return product;

  let changed = false;
  const repairedPrintAreas = product.print_areas.map((printArea, areaIndex) => {
    const variantIds = printArea.variant_ids ?? [];
    if (areaIndex === defaultAreaIndex) return { ...printArea, variant_ids: variantIds };

    const filteredVariantIds = variantIds.filter((variantId) => {
      const keep = !legacyVariantIds.has(variantId);
      if (!keep) changed = true;
      return keep;
    });
    return { ...printArea, variant_ids: filteredVariantIds };
  });

  const defaultVariantIds = repairedPrintAreas[defaultAreaIndex]?.variant_ids ?? [];
  for (const variantId of legacyVariantIds) {
    if (!defaultVariantIds.includes(variantId)) {
      defaultVariantIds.push(variantId);
      changed = true;
    }
  }
  if (!changed) return product;

  const repairPayload = {
    ...input.basePayload,
    variants: buildPrintifyVariantUpdatePayload(product),
    // Echo back only our uploads: Printify adds layers (e.g. a neck text_layer.svg) whose ids it rejects on PUT with code 8253.
    print_areas: buildPrintifyPrintAreaUpdatePayload(
      repairedPrintAreas,
      new Set([input.defaultImageId, ...input.expectedImageGroups.map((group) => group.imageId)]),
    ),
  };
  const repairedProduct = await input.client.updateProduct(
    input.shopId,
    input.productId,
    repairPayload,
  );
  console.log("[Printify] Repaired legacy variant assignments:", {
    productId: input.productId,
    movedVariantCount: legacyVariantIds.size,
    defaultImageId: input.defaultImageId,
  });
  return repairedProduct;
}

function buildPrintifyVariantUpdatePayload(
  product: PrintifyProductResponse,
): Array<Record<string, unknown>> {
  return (product.variants ?? []).map((variant) => ({
    id: variant.id,
    price: variant.price ?? 2000,
    is_enabled: variant.is_enabled ?? false,
    ...(variant.is_default ? { is_default: true } : {}),
    ...(variant.sku ? { sku: variant.sku } : {}),
  }));
}

function buildPrintifyPrintAreaUpdatePayload(
  printAreas: NonNullable<PrintifyProductResponse["print_areas"]>,
  ownImageIds: Set<string>,
): Array<Record<string, unknown>> {
  return printAreas
    .map((printArea) => ({
      variant_ids: printArea.variant_ids ?? [],
      placeholders: (printArea.placeholders ?? [])
        .map((placeholder) => ({
          ...placeholder,
          images: (placeholder.images ?? []).filter((image) => ownImageIds.has(image.id)),
        }))
        .filter((placeholder) => placeholder.images.length > 0)
        .map((placeholder) => ({
          position: placeholder.position,
          images: placeholder.images.map((image) => ({
            id: image.id,
            ...(typeof image.x === "number" ? { x: image.x } : {}),
            ...(typeof image.y === "number" ? { y: image.y } : {}),
            ...(typeof image.scale === "number" ? { scale: image.scale } : {}),
            ...(typeof image.angle === "number" ? { angle: image.angle } : {}),
          })),
        })),
    }))
    .filter((printArea) => printArea.variant_ids.length > 0 && printArea.placeholders.length > 0);
}

function reconcileImageGroupsWithLiveCatalog(
  imageGroups: Array<{ imageId: string; variantIds: number[] }> | undefined,
  catalogVariantIds: number[],
  enabledVariantIds: number[],
  defaultImageId?: string | null,
): Array<{ imageId: string; variantIds: number[] }> | undefined {
  if (!imageGroups?.length) return undefined;

  const catalogVariantIdSet = new Set(catalogVariantIds);
  const assignedVariantIds = new Set<number>();
  const duplicateVariantIds = new Set<number>();
  const reconciledGroups = imageGroups
    .map((group) => ({
      ...group,
      variantIds: group.variantIds.filter((variantId) => {
        if (!catalogVariantIdSet.has(variantId)) return false;
        if (assignedVariantIds.has(variantId)) duplicateVariantIds.add(variantId);
        assignedVariantIds.add(variantId);
        return true;
      }),
    }))
    .filter((group) => group.variantIds.length > 0);

  if (duplicateVariantIds.size > 0) {
    throw new PrintifyPlaceholderValidationError(
      `Printify image groups assign variants more than once: ${Array.from(duplicateVariantIds).join(", ")}.`,
    );
  }

  const enabledSet = new Set(enabledVariantIds);
  const unassignedVariantIds = catalogVariantIds.filter(
    (variantId) => !assignedVariantIds.has(variantId),
  );
  const unassignedEnabled = unassignedVariantIds.filter((variantId) => enabledSet.has(variantId));
  if (unassignedEnabled.length > 0) {
    throw new PrintifyPlaceholderValidationError(
      `Printify image groups are missing live catalog variants: ${unassignedEnabled.join(", ")}.`,
    );
  }

  // Printify adds catalog variants before our cached color groups learn about them. Those are
  // disabled on the product, so park them on the default design like the post-create repair does.
  if (unassignedVariantIds.length > 0 && reconciledGroups.length > 0) {
    const target =
      reconciledGroups.find((group) => group.imageId === defaultImageId) ?? reconciledGroups[0];
    target.variantIds = [...target.variantIds, ...unassignedVariantIds];
  }

  return reconciledGroups;
}

export async function pollPrintifyMockups(input: {
  client: PrintifyClient;
  shopId: number;
  productId: string;
  maxWaitMs: number;
  intervalMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ParsedPrintifyMockupImage[]> {
  const now = input.now ?? Date.now;
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const start = now();
  let attempts = 0;

  while (now() - start <= input.maxWaitMs) {
    const product = await input.client.getProduct(input.shopId, input.productId);
    const images = parsePrintifyMockupImages(product.id, product.images ?? []);
    if (images.length > 0) return images;

    attempts++;
    // Adaptive backoff: base intervalMs + 1.5s per retry, capped at 12s.
    // e.g. 3s → 4.5s → 6s → 7.5s → 9s → 10.5s → 12s → 12s ...
    const delay = Math.min(input.intervalMs + (attempts - 1) * 1500, 12000);
    await sleep(delay);
  }

  throw new PrintifyMockupTimeoutError(input.productId, input.maxWaitMs);
}

export function parsePrintifyMockupImages(
  productId: string,
  images: PrintifyProductImage[],
): ParsedPrintifyMockupImage[] {
  return images
    .filter((image) => Boolean(image.src))
    .map((image, index) => {
      const mockupType = inferMockupType(image, index);
      return {
        printifyMockupId: image.mockup_id ?? image.id ?? `${productId}-${mockupType}-${index}`,
        variantIds: image.variant_ids ?? [],
        viewPosition: image.position ?? mockupType,
        sourceUrl: image.src,
        mockupType,
        isDefault: image.is_default ?? index === 0,
        cameraLabel: toCameraLabel(mockupType),
      };
    });
}

function mmToPrintifyCoords(
  placement?: Placement,
  printArea: { widthMm: number; heightMm: number } = DEFAULT_PRINT_AREA,
): { x: number; y: number; scale: number; angle: number } {
  if (!placement) {
    return { x: 0.5, y: 0.5, scale: 1, angle: 0 };
  }

  const centerXMm = placement.xMm + placement.widthMm / 2;
  const centerYMm = placement.yMm + placement.heightMm / 2;

  return {
    x: round4(centerXMm / printArea.widthMm),
    y: round4(centerYMm / printArea.heightMm),
    scale: round4(placement.widthMm / printArea.widthMm),
    angle: placement.rotationDeg,
  };
}

function inferMockupType(image: PrintifyProductImage, index: number): string {
  const position = normalizeType(image.position);
  if (position) return position;

  const source = `${image.id ?? ""} ${image.src}`.toLowerCase();
  if (source.includes("person")) return `person_${index + 1}`;
  if (source.includes("hanging")) return "hanging";
  if (source.includes("folded")) return "folded";
  if (source.includes("closeup") || source.includes("close-up")) return "closeup";
  return "front";
}

function normalizeType(value: string | undefined): string | null {
  if (!value) return null;
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || null
  );
}

function toCameraLabel(mockupType: string): string | null {
  return (
    mockupType
      .split("_")
      .filter(Boolean)
      .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
      .join(" ") || null
  );
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}
