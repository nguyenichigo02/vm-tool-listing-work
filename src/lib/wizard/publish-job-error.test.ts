import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { publishJobErrorMessage } from "./publish-job-error";

describe("persisted publish job error display", () => {
  it("shows the exact technical provider error before the generic stored message", () => {
    assert.equal(
      publishJobErrorMessage(
        {
          progressData: {
            technicalError:
              "Printify rejected the request (400): Validation failed. Image has low quality (code 8203).",
          },
          lastError: "Tạo hoặc cập nhật sản phẩm Printify thất bại",
        },
        "Publish lên Printify bị lỗi",
      ),
      "Printify rejected the request (400): Validation failed. Image has low quality (code 8203).",
    );
  });

  it("falls back to the stored user message and then the stage fallback", () => {
    assert.equal(
      publishJobErrorMessage(
        { progressData: { technicalError: "" }, lastError: "Stored error" },
        "Fallback error",
      ),
      "Stored error",
    );
    assert.equal(publishJobErrorMessage({}, "Fallback error"), "Fallback error");
  });
});
