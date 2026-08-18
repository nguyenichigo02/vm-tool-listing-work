export function variantLimitExceededBody(input: {
  selectedCount: number;
  limit: number;
  excessCount: number;
}) {
  return {
    code: "PRINTIFY_VARIANT_LIMIT_EXCEEDED" as const,
    error: `Bạn đang chọn ${input.selectedCount} biến thể. Printify chỉ cho phép tối đa ${input.limit} biến thể. Hãy bỏ bớt ${input.excessCount} biến thể trước khi publish.`,
    selectedCount: input.selectedCount,
    limit: input.limit,
    excessCount: input.excessCount,
  };
}

export function variantCheckUnavailableBody() {
  return {
    code: "PRINTIFY_VARIANT_CHECK_UNAVAILABLE" as const,
    error: "Chưa kiểm tra được số lượng biến thể Printify. Vui lòng thử lại.",
  };
}

export function noVariantsSelectedBody() {
  return {
    code: "PRINTIFY_NO_VARIANTS_SELECTED" as const,
    error: "Chưa có biến thể Printify hợp lệ. Hãy chọn ít nhất một màu và size trước khi publish.",
  };
}

export function draftChangedDuringPublishBody() {
  return {
    code: "DRAFT_CHANGED_DURING_PUBLISH" as const,
    error: "Draft vừa được thay đổi. Vui lòng kiểm tra lại màu/size rồi publish lại.",
  };
}
