import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PrintifyArtworkValidationError } from "../printify/artwork-normalizer";
import {
  type PrintifyErrorMetadata,
  PrintifyServerError,
  PrintifyValidationError,
} from "../printify/client";
import { PrintifyPlaceholderValidationError } from "../printify/variant-placement-groups";
import {
  AmbiguousExternalWriteError,
  isNonRetryablePrintifyPublishError,
  publishUserMessageForCode,
} from "./errors";

function printifyMetadata(status: number): PrintifyErrorMetadata {
  return {
    status,
    endpoint: "/shops/shop-1/products.json",
    method: "POST",
    responseBody: "{}",
  };
}

describe("publish user messages", () => {
  it("uses Vietnamese user-facing messages", () => {
    assert.equal(
      publishUserMessageForCode("PRINTIFY_RATE_LIMITED"),
      "Printify đang giới hạn tần suất yêu cầu. Hệ thống sẽ tự thử lại.",
    );
    assert.equal(
      publishUserMessageForCode("SHOPIFY_SYNC_TIMEOUT"),
      "Printify chưa đồng bộ sản phẩm sang Shopify trong thời gian cho phép. Vui lòng kiểm tra sản phẩm trước khi thử lại.",
    );
  });

  it("does not expose technical raw errors for unknown codes", () => {
    assert.equal(
      publishUserMessageForCode("UNKNOWN"),
      "Có lỗi xảy ra khi publish. Vui lòng thử lại hoặc liên hệ kỹ thuật.",
    );
    assert.equal(
      publishUserMessageForCode("Raw stack trace: token=secret"),
      "Có lỗi xảy ra khi publish. Vui lòng thử lại hoặc liên hệ kỹ thuật.",
    );
  });

  it("uses manual-recovery messages for ambiguous external writes", () => {
    assert.equal(
      publishUserMessageForCode("PRINTIFY_AMBIGUOUS_WRITE"),
      "Chưa xác nhận được trạng thái cập nhật trên Printify. Vui lòng kiểm tra sản phẩm và thử lại thủ công.",
    );
    assert.equal(
      publishUserMessageForCode("SHOPIFY_AMBIGUOUS_WRITE"),
      "Chưa xác nhận được trạng thái cập nhật trên Shopify. Vui lòng kiểm tra sản phẩm và thử lại thủ công.",
    );
    assert.equal(
      publishUserMessageForCode("SHOPIFY_MEDIA_AMBIGUOUS_WRITE"),
      "Shopify có thể đã nhận hình ảnh nhưng hệ thống chưa xác nhận được kết quả. Vui lòng kiểm tra hình ảnh và thử lại thủ công.",
    );
  });

  it("keeps ambiguous write stage and operation metadata", () => {
    const error = new AmbiguousExternalWriteError({
      stage: "SHOPIFY",
      reasonCode: "SHOPIFY_MEDIA_AMBIGUOUS_WRITE",
      operation: "productCreateMedia",
    });

    assert.equal(error.stage, "SHOPIFY");
    assert.equal(error.reasonCode, "SHOPIFY_MEDIA_AMBIGUOUS_WRITE");
    assert.equal(error.operation, "productCreateMedia");
  });
});

describe("Printify publish retry policy", () => {
  it("does not retry deterministic app artwork validation", () => {
    assert.equal(
      isNonRetryablePrintifyPublishError(
        new PrintifyArtworkValidationError("Printify artwork contains no visible artwork."),
      ),
      true,
    );
    assert.equal(
      isNonRetryablePrintifyPublishError(
        new PrintifyPlaceholderValidationError("No native front placeholder"),
      ),
      true,
    );
  });

  it("does not retry provider 400 or 422 validation", () => {
    assert.equal(
      isNonRetryablePrintifyPublishError(
        new PrintifyValidationError("validation", printifyMetadata(400)),
      ),
      true,
    );
    assert.equal(
      isNonRetryablePrintifyPublishError(
        new PrintifyValidationError("validation", printifyMetadata(422)),
      ),
      true,
    );
  });

  it("keeps transient Printify server failures retryable", () => {
    assert.equal(
      isNonRetryablePrintifyPublishError(new PrintifyServerError("server", printifyMetadata(500))),
      false,
    );
    assert.equal(isNonRetryablePrintifyPublishError(new Error("ECONNRESET")), false);
  });
});
