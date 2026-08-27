import { describe, expect, it } from "vitest";
import { inspectGmailThreadCache } from "../src/lib/mailboxes/gmail-thread-cache";

describe("Gmail thread cache inspection", () => {
  it("keeps a complete cache as a fallback while requesting inline-image refresh", () => {
    expect(inspectGmailThreadCache([
      { body: '<img src="cid:image0.jpeg">', attachmentsScannedAt: new Date(), attachmentScanVersion: 1 },
      { body: "<p>reply</p>", attachmentsScannedAt: new Date(), attachmentScanVersion: 1 },
    ], 2)).toEqual({ complete: true, needsRefresh: true, needsAttachmentRepair: false });
  });

  it("accepts a complete cache whose inline images are already resolved", () => {
    expect(inspectGmailThreadCache([
      { body: '<img src="data:image/png;base64,abc">', attachmentsScannedAt: new Date(), attachmentScanVersion: 1 },
    ], 1)).toEqual({ complete: true, needsRefresh: false, needsAttachmentRepair: false });
  });

  it("requests repair when a legacy scan predates outbound MIME persistence", () => {
    expect(inspectGmailThreadCache([
      {
        body: "<p>sent reply with attachment</p>",
        attachmentsScannedAt: new Date(),
        attachmentScanVersion: 0,
      },
    ], 1)).toEqual({
      complete: true,
      needsRefresh: true,
      needsAttachmentRepair: true,
    });
  });

  it("requests repair for a complete message whose attachment scan has not run", () => {
    expect(inspectGmailThreadCache([
      { body: "<p>customer message</p>", attachmentsScannedAt: null },
    ], 1)).toEqual({
      complete: true,
      needsRefresh: true,
      needsAttachmentRepair: true,
    });
  });

  it("does not treat an incomplete cache as a safe display fallback", () => {
    expect(inspectGmailThreadCache([
      { body: "<p>only one</p>" },
    ], 2)).toEqual({ complete: false, needsRefresh: false, needsAttachmentRepair: false });
  });
});
