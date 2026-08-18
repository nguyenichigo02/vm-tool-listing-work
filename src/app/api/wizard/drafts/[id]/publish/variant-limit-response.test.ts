import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  draftChangedDuringPublishBody,
  noVariantsSelectedBody,
  variantCheckUnavailableBody,
  variantLimitExceededBody,
} from "./variant-limit-response";

describe("publish variant preflight responses", () => {
  it("returns an actionable overflow contract", () => {
    assert.deepEqual(variantLimitExceededBody({ selectedCount: 106, limit: 100, excessCount: 6 }), {
      code: "PRINTIFY_VARIANT_LIMIT_EXCEEDED",
      error:
        "Bạn đang chọn 106 biến thể. Printify chỉ cho phép tối đa 100 biến thể. Hãy bỏ bớt 6 biến thể trước khi publish.",
      selectedCount: 106,
      limit: 100,
      excessCount: 6,
    });
  });

  it("returns a retryable unavailable contract", () => {
    assert.deepEqual(variantCheckUnavailableBody(), {
      code: "PRINTIFY_VARIANT_CHECK_UNAVAILABLE",
      error: "Chưa kiểm tra được số lượng biến thể Printify. Vui lòng thử lại.",
    });
  });

  it("rejects an empty variant selection", () => {
    assert.deepEqual(noVariantsSelectedBody(), {
      code: "PRINTIFY_NO_VARIANTS_SELECTED",
      error:
        "Chưa có biến thể Printify hợp lệ. Hãy chọn ít nhất một màu và size trước khi publish.",
    });
  });

  it("asks the user to retry when the draft changed after preflight", () => {
    assert.deepEqual(draftChangedDuringPublishBody(), {
      code: "DRAFT_CHANGED_DURING_PUBLISH",
      error: "Draft vừa được thay đổi. Vui lòng kiểm tra lại màu/size rồi publish lại.",
    });
  });
});
