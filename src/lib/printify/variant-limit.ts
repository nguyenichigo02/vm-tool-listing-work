export const PRINTIFY_MAX_ENABLED_VARIANTS = 100;

export type PrintifyVariantLimitResult = {
  selectedCount: number;
  limit: number;
  excessCount: number;
  exceeded: boolean;
  enabledVariantIds: number[];
};

export class PrintifyVariantLimitError extends Error {
  readonly code = "PRINTIFY_VARIANT_LIMIT_EXCEEDED" as const;
  readonly selectedCount: number;
  readonly limit: number;
  readonly excessCount: number;

  constructor(result: PrintifyVariantLimitResult) {
    super(
      `Bạn đang chọn ${result.selectedCount} biến thể. Printify chỉ cho phép tối đa ${result.limit} biến thể. Hãy bỏ bớt ${result.excessCount} biến thể trước khi publish.`,
    );
    this.name = "PrintifyVariantLimitError";
    this.selectedCount = result.selectedCount;
    this.limit = result.limit;
    this.excessCount = result.excessCount;
  }
}

export function evaluatePrintifyVariantLimit(
  enabledVariantIds: number[],
): PrintifyVariantLimitResult {
  const uniqueIds = [...new Set(enabledVariantIds)].sort((a, b) => a - b);
  const selectedCount = uniqueIds.length;
  const excessCount = Math.max(0, selectedCount - PRINTIFY_MAX_ENABLED_VARIANTS);

  return {
    selectedCount,
    limit: PRINTIFY_MAX_ENABLED_VARIANTS,
    excessCount,
    exceeded: excessCount > 0,
    enabledVariantIds: uniqueIds,
  };
}

export function assertPrintifyVariantLimit(
  enabledVariantIds: number[],
): PrintifyVariantLimitResult {
  const result = evaluatePrintifyVariantLimit(enabledVariantIds);
  if (result.exceeded) {
    throw new PrintifyVariantLimitError(result);
  }
  return result;
}

export function countSelectedAvailableCombinations(
  selectedColors: Array<{ id: string; availableSizes?: Set<string> | null }>,
  sizesByColorId: Map<string, Set<string>>,
): number {
  return selectedColors.reduce((total, color) => {
    const selected = sizesByColorId.get(color.id) ?? new Set<string>();
    if (color.availableSizes == null) return total + selected.size;
    return total + [...selected].filter((size) => color.availableSizes?.has(size)).length;
  }, 0);
}
