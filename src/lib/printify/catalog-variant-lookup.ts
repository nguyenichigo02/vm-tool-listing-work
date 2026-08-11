import { prisma } from "@/lib/db";
import { getCatalogVariants } from "./catalog-service";
import type { CatalogReadResult } from "./catalog-types";

export interface CatalogLookupTemplate {
  printifyBlueprintId: number;
  printifyPrintProviderId: number;
  enabledVariantIds: number[];
}

export interface CatalogLookupColor {
  id: string;
  name: string;
  printifyColorId: string | null;
}

export interface CatalogLookupDraft {
  tenantId: string;
  enabledVariantIdsOverride: number[];
  enabledColorIds: string[];
  template: CatalogLookupTemplate | null;
  colors: CatalogLookupColor[];
}

export interface CatalogVariantLookupDependencies {
  readDraft: (draftId: string) => Promise<CatalogLookupDraft | null>;
  readCatalog: (input: {
    tenantId: string;
    blueprintId: number;
    printProviderId: number;
    preferredAccountId: string | null;
  }) => Promise<CatalogReadResult>;
}

const defaultDependencies: CatalogVariantLookupDependencies = {
  readDraft: async (draftId) => {
    const draft = await prisma.wizardDraft.findUnique({
      where: { id: draftId },
      select: {
        tenantId: true,
        storeId: true,
        enabledVariantIdsOverride: true,
        enabledColorIds: true,
        template: {
          select: {
            printifyBlueprintId: true,
            printifyPrintProviderId: true,
            enabledVariantIds: true,
          },
        },
        store: {
          select: {
            colors: {
              select: { id: true, name: true, printifyColorId: true },
            },
          },
        },
      },
    });
    if (!draft) return null;

    let template = draft.template;
    if (!template && draft.storeId) {
      template = await prisma.storeMockupTemplate.findFirst({
        where: { storeId: draft.storeId, isDefault: true },
        select: {
          printifyBlueprintId: true,
          printifyPrintProviderId: true,
          enabledVariantIds: true,
        },
      });
    }

    return {
      tenantId: draft.tenantId,
      enabledVariantIdsOverride: draft.enabledVariantIdsOverride,
      enabledColorIds: draft.enabledColorIds,
      template,
      colors: draft.store?.colors ?? [],
    };
  },
  readCatalog: getCatalogVariants,
};

export async function buildVariantColorLookup(
  input: {
    draftId: string;
    preferredAccountId: string | null;
  },
  dependencies: CatalogVariantLookupDependencies = defaultDependencies,
): Promise<Map<number, { colorName: string }>> {
  const draft = await dependencies.readDraft(input.draftId);
  const lookup = new Map<number, { colorName: string }>();
  if (!draft?.template) return lookup;

  const enabledVariantIds =
    draft.enabledVariantIdsOverride.length > 0
      ? draft.enabledVariantIdsOverride
      : draft.template.enabledVariantIds;
  const enabledVariantSet = new Set(enabledVariantIds);
  const selectedColorSet = new Set(draft.enabledColorIds);
  const selectedColors = draft.colors.filter((color) => selectedColorSet.has(color.id));

  const catalog = await dependencies.readCatalog({
    tenantId: draft.tenantId,
    blueprintId: draft.template.printifyBlueprintId,
    printProviderId: draft.template.printifyPrintProviderId,
    preferredAccountId: input.preferredAccountId,
  });

  for (const variant of catalog.variants) {
    if (!enabledVariantSet.has(variant.id)) continue;
    const color = selectedColors.find((candidate) =>
      variantMatchesColor(variant, {
        name: candidate.name,
        printifyColorId: candidate.printifyColorId,
      }),
    );
    if (color) lookup.set(variant.id, { colorName: color.name });
  }

  return lookup;
}

export function variantMatchesColor(
  variant: { title: string; options?: Record<string, string | undefined> | null },
  color: { name: string; printifyColorId?: string | null },
): boolean {
  const titleParts = variant.title.split(/[/,|]/g);
  const variantKeys = new Set(
    [
      variant.options?.color ?? "",
      ...Object.values(variant.options ?? {}),
      variant.title,
      ...titleParts,
    ]
      .filter((value): value is string => Boolean(value))
      .map(normalizeColorKey),
  );

  return [color.printifyColorId, color.name].some(
    (value) => value && variantKeys.has(normalizeColorKey(value)),
  );
}

export function normalizeColorKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
