import { describe, expect, it } from "vitest";
import { loadInboundAttachmentForMailbox } from "./gmail-inbound-attachment-download";
import type { InboundAttachmentDownloadRecord } from "./gmail-inbound-attachment-download";

function attachment(overrides: Partial<InboundAttachmentDownloadRecord> = {}) {
  return {
    id: "attachment-1",
    filename: "photo.jpg",
    contentType: "image/jpeg",
    byteSize: 5,
    storagePath: "mailboxes/tenant/mailbox/message/photo.jpg",
    state: "AVAILABLE",
    mailboxId: "mailbox-1",
    gmailMessageLink: { mailboxId: "mailbox-1" },
    ...overrides,
  };
}

describe("loadInboundAttachmentForMailbox", () => {
  it("loads an available attachment only for its owning mailbox", async () => {
    const result = await loadInboundAttachmentForMailbox(
      { mailboxId: "mailbox-1", attachmentId: "attachment-1" },
      {
        findAttachment: async () => attachment(),
        getBuffer: async () => Buffer.from("photo"),
      },
    );

    expect(result).toEqual({
      ok: true,
      attachment: {
        id: "attachment-1",
        filename: "photo.jpg",
        contentType: "image/jpeg",
        byteSize: 5,
      },
      bytes: Buffer.from("photo"),
    });
  });

  it.each([
    ["missing row", null],
    ["cross-mailbox row", attachment({ mailboxId: "mailbox-2" })],
    ["cross-mailbox parent", attachment({ gmailMessageLink: { mailboxId: "mailbox-2" } })],
    ["unavailable row", attachment({ state: "FAILED" })],
    ["missing storage path", attachment({ storagePath: null })],
  ])("returns not found for %s", async (_label, row) => {
    const result = await loadInboundAttachmentForMailbox(
      { mailboxId: "mailbox-1", attachmentId: "attachment-1" },
      {
        findAttachment: async () => row,
        getBuffer: async () => Buffer.from("photo"),
      },
    );

    expect(result).toEqual({ ok: false, reason: "NOT_FOUND" });
  });

  it("does not expose a missing or corrupt stored file", async () => {
    const result = await loadInboundAttachmentForMailbox(
      { mailboxId: "mailbox-1", attachmentId: "attachment-1" },
      {
        findAttachment: async () => attachment(),
        getBuffer: async () => {
          throw new Error("file missing");
        },
      },
    );

    expect(result).toEqual({ ok: false, reason: "NOT_FOUND" });

    const mismatched = await loadInboundAttachmentForMailbox(
      { mailboxId: "mailbox-1", attachmentId: "attachment-1" },
      {
        findAttachment: async () => attachment({ byteSize: 99 }),
        getBuffer: async () => Buffer.from("photo"),
      },
    );

    expect(mismatched).toEqual({ ok: false, reason: "NOT_FOUND" });
  });
});
