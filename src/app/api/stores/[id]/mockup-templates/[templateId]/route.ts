import type { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import {
  normalizeMoneyValue,
  normalizePriceBySizeDefault,
} from "@/lib/pricing/template-pricing";
import { enqueueCatalogRefresh } from "@/lib/printify/catalog-queue";
import { deleteTemplate, updateTemplate } from "@/lib/stores/store-service";

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; templateId: string }> },
) {
  const { session, response } = await requireFeature("stores");
  if (response) return response;

  const { id: storeId, templateId } = await params;

  // Verify store belongs to tenant
  const store = await prisma.store.findFirst({
    where: { id: storeId, tenantId: session.tenantId },
    include: {
      printifyShop: { select: { printifyAccountId: true } },
    },
  });
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  // Verify template belongs to store
  const template = await prisma.storeMockupTemplate.findFirst({
    where: { id: templateId, storeId },
  });
  if (!template) {
    return NextResponse.json({ error: "Template not found" }, { status: 404 });
  }

  const body = await request.json();

  if (body.basePriceUsd != null && normalizeMoneyValue(body.basePriceUsd) == null) {
    return NextResponse.json(
      { error: "basePriceUsd must be a positive finite number" },
      { status: 400 },
    );
  }
  if (
    body.priceBySizeDefault != null &&
    normalizePriceBySizeDefault(body.priceBySizeDefault) == null
  ) {
    return NextResponse.json(
      { error: "priceBySizeDefault must be { sizeName: positivePrice }" },
      { status: 400 },
    );
  }

  const result = await updateTemplate(templateId, {
    name: body.name,
    printifyBlueprintId: body.printifyBlueprintId,
    printifyPrintProviderId: body.printifyPrintProviderId,
    blueprintTitle: body.blueprintTitle,
    printProviderTitle: body.printProviderTitle,
    previewUrl: body.previewUrl,
    position: body.position,
    enabledVariantIds: body.enabledVariantIds,
    enabledSizes: body.enabledSizes,
    defaultPlacement: body.defaultPlacement as Prisma.InputJsonValue,
    defaultAspectRatio: body.defaultAspectRatio,
    storePresetSnapshot: body.storePresetSnapshot as Prisma.InputJsonValue,
    printAreasByView: body.printAreasByView as Prisma.InputJsonValue,
    blueprintImageUrl: body.blueprintImageUrl,
    blueprintBrand: body.blueprintBrand,
    defaultMockupSource: body.defaultMockupSource,
    basePriceUsd:
      body.basePriceUsd === undefined ? undefined : body.basePriceUsd ?? null,
    priceBySizeDefault:
      body.priceBySizeDefault === undefined
        ? undefined
        : body.priceBySizeDefault ?? null,
    defaultTags: body.defaultTags,
    defaultCollections: body.defaultCollections,
    colorIds: body.colorIds,
  });

  const nextBlueprintId = body.printifyBlueprintId ?? template.printifyBlueprintId;
  const nextPrintProviderId =
    body.printifyPrintProviderId ?? template.printifyPrintProviderId;
  const catalogPairChanged =
    nextBlueprintId !== template.printifyBlueprintId ||
    nextPrintProviderId !== template.printifyPrintProviderId;
  if (catalogPairChanged) {
    await enqueueCatalogRefresh({
      tenantId: session.tenantId,
      blueprintId: nextBlueprintId,
      printProviderId: nextPrintProviderId,
      includeOutOfStock: true,
      preferredAccountId: store.printifyShop?.printifyAccountId ?? null,
    }).catch((error) => {
      console.warn("[PrintifyCatalog] Failed to enqueue template catalog prewarm:", {
        blueprintId: nextBlueprintId,
        printProviderId: nextPrintProviderId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  return NextResponse.json(result);
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; templateId: string }> },
) {
  const { session, response } = await requireFeature("stores");
  if (response) return response;

  const { id: storeId, templateId } = await params;

  // Verify store belongs to tenant
  const store = await prisma.store.findFirst({
    where: { id: storeId, tenantId: session.tenantId },
  });
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  // Verify template belongs to store
  const template = await prisma.storeMockupTemplate.findFirst({
    where: { id: templateId, storeId },
  });
  if (!template) {
    return NextResponse.json({ error: "Template not found" }, { status: 404 });
  }

  await deleteTemplate(templateId);
  return NextResponse.json({ success: true });
}
