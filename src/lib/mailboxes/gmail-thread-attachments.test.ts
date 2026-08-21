import { describe, expect, it } from "vitest";
import { groupComposerAttachmentsByMessageId } from "./gmail-thread-attachments";

describe("gmail thread attachments", () => {
  it("maps sent composer files to display attachments grouped by Gmail message", () => {
    const result = groupComposerAttachmentsByMessageId(
      [
        {
          id: "attachment-1",
          gmailMessageId: "gmail-message-1",
          filename: "blouse size chart.png",
          byteSize: 109878,
          storagePath:
            "mailboxes/default-tenant/mailbox/conversation/composer-attachments/attachment-1-blouse size chart.png",
        },
        {
          id: "attachment-2",
          gmailMessageId: "gmail-message-1",
          filename: "measurements.txt",
          byteSize: 42,
          storagePath: "mailboxes/default-tenant/mailbox/conversation/measurements.txt",
        },
        {
          id: "attachment-3",
          gmailMessageId: "gmail-message-2",
          filename: "other.png",
          byteSize: 10,
          storagePath: "mailboxes/default-tenant/mailbox/conversation/other.png",
        },
      ],
      (storagePath) => `/api/files/${storagePath}`,
    );

    expect(result.get("gmail-message-1")).toEqual([
      {
        id: "attachment-1",
        filename: "blouse size chart.png",
        size: "109878",
        url: "/api/files/mailboxes/default-tenant/mailbox/conversation/composer-attachments/attachment-1-blouse size chart.png",
      },
      {
        id: "attachment-2",
        filename: "measurements.txt",
        size: "42",
        url: "/api/files/mailboxes/default-tenant/mailbox/conversation/measurements.txt",
      },
    ]);
    expect(result.get("gmail-message-2")).toEqual([
      {
        id: "attachment-3",
        filename: "other.png",
        size: "10",
        url: "/api/files/mailboxes/default-tenant/mailbox/conversation/other.png",
      },
    ]);
  });

  it("does not create a display entry for attachments without a sent Gmail message", () => {
    const result = groupComposerAttachmentsByMessageId(
      [
        {
          id: "ready-attachment",
          gmailMessageId: null,
          filename: "draft.png",
          byteSize: 10,
          storagePath: "pending",
        },
      ],
      (storagePath) => `/api/files/${storagePath}`,
    );

    expect(result.size).toBe(0);
  });
});
