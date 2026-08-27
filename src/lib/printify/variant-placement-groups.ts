export interface PrintifyImageVariantGroup {
  imageId: string;
  variantIds: number[];
}

export interface PrintifyCatalogPlacementVariant {
  id: number;
  placeholders?: Array<{
    position: string;
    width: number;
    height: number;
  }>;
}

/**
 * Printify variants of the same garment can use different native placeholder
 * dimensions (for example S, M and L+). Keeping those variants in one
 * print_area lets Printify canonicalize the placement against only one of the
 * dimensions, which shifts the design for the other sizes.
 *
 * Preserve the existing design/color assignment while splitting each image
 * group into homogeneous placeholder-size groups.
 */
export function splitImageGroupsByPlaceholder(input: {
  imageGroups: PrintifyImageVariantGroup[];
  catalogVariants?: PrintifyCatalogPlacementVariant[];
  position?: string;
}): PrintifyImageVariantGroup[] {
  if (!input.catalogVariants?.length) return input.imageGroups;

  const position = input.position ?? "front";
  const variantById = new Map(input.catalogVariants.map((variant) => [variant.id, variant]));
  const result: PrintifyImageVariantGroup[] = [];

  for (const imageGroup of input.imageGroups) {
    const buckets = new Map<string, number[]>();

    for (const variantId of imageGroup.variantIds) {
      const placeholder = variantById
        .get(variantId)
        ?.placeholders?.find((candidate) => candidate.position === position);
      const key = placeholder
        ? `${placeholder.width}x${placeholder.height}`
        : "unknown-placeholder";
      const ids = buckets.get(key) ?? [];
      ids.push(variantId);
      buckets.set(key, ids);
    }

    for (const variantIds of buckets.values()) {
      result.push({ imageId: imageGroup.imageId, variantIds });
    }
  }

  return result;
}
