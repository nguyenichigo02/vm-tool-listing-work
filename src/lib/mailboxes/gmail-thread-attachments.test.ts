import { describe, expect, it } from "vitest";
import {
  groupComposerAttachmentsByMessageId,
  groupInboundAttachmentsByMessageId,
  mergeThreadAttachmentsByMessageId,
} from "./gmail-thread-attachments";

describe("gmail thread attachments", () => {
  it("maps sent composer files to display attachments grouped by Gmail message", () => {
    const result = groupComposerAttachmentsByMessageId(
      [
        {
          id: "attachment-1",
          gmailMessageId: "gmail-message-1",
          filename: "blouse size chart.png",
          contentType: "image/png",
          byteSize: 109878,
          storagePath:
            "mailboxes/default-tenant/mailbox/conversation/composer-attachments/attachment-1-blouse size chart.png",
        },
        {
          id: "attachment-2",
          gmailMessageId: "gmail-message-1",
          filename: "measurements.txt",
          contentType: "text/plain",
          byteSize: 42,
          storagePath: "mailboxes/default-tenant/mailbox/conversation/measurements.txt",
        },
        {
          id: "attachment-3",
          gmailMessageId: "gmail-message-2",
          filename: "other.png",
          contentType: "image/png",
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
        contentType: "image/png",
        size: "109878",
        url: "/api/files/mailboxes/default-tenant/mailbox/conversation/composer-attachments/attachment-1-blouse size chart.png",
      },
      {
        id: "attachment-2",
        filename: "measurements.txt",
        contentType: "text/plain",
        size: "42",
        url: "/api/files/mailboxes/default-tenant/mailbox/conversation/measurements.txt",
      },
    ]);
    expect(result.get("gmail-message-2")).toEqual([
      {
        id: "attachment-3",
        filename: "other.png",
        contentType: "image/png",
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
          contentType: "image/png",
          byteSize: 10,
          storagePath: "pending",
        },
      ],
      (storagePath) => `/api/files/${storagePath}`,
    );

    expect(result.size).toBe(0);
  });

  it("builds authenticated inbound URLs and merges them with sent files", () => {
    const inbound = groupInboundAttachmentsByMessageId(
      [
        {
          id: "inbound-1",
          gmailMessageId: "gmail-message-1",
          filename: "customer photo.jpg",
          contentType: "image/jpeg",
          byteSize: 2048,
        },
      ],
      (attachmentId) => `/api/mailbox-proxy/message-attachments/${attachmentId}`,
    );
    const sent = groupComposerAttachmentsByMessageId(
      [
        {
          id: "sent-1",
          gmailMessageId: "gmail-message-1",
          filename: "reply.pdf",
          contentType: "application/pdf",
          byteSize: 10,
          storagePath: "reply.pdf",
        },
      ],
      (storagePath) => `/api/files/${storagePath}`,
    );

    expect(mergeThreadAttachmentsByMessageId(sent, inbound).get("gmail-message-1")).toEqual([
      {
        id: "sent-1",
        filename: "reply.pdf",
        contentType: "application/pdf",
        size: "10",
        url: "/api/files/reply.pdf",
      },
      {
        id: "inbound-1",
        filename: "customer photo.jpg",
        contentType: "image/jpeg",
        size: "2048",
        url: "/api/mailbox-proxy/message-attachments/inbound-1",
      },
    ]);
  });

  it("keeps the composer copy when Gmail MIME contains the same sent attachment", () => {
    const composer = groupComposerAttachmentsByMessageId(
      [
        {
          id: "composer-1",
          gmailMessageId: "gmail-message-1",
          filename: "Size Chart.PNG",
          contentType: "image/png",
          byteSize: 109878,
          storagePath: "composer/size-chart.png",
        },
      ],
      (storagePath) => `/api/files/${storagePath}`,
    );
    const gmailMime = groupInboundAttachmentsByMessageId(
      [
        {
          id: "mime-1",
          gmailMessageId: "gmail-message-1",
          filename: " size chart.png ",
          contentType: "IMAGE/PNG",
          byteSize: 109878,
        },
      ],
      (attachmentId) => `/api/mailbox-proxy/message-attachments/${attachmentId}`,
    );

    expect(mergeThreadAttachmentsByMessageId(composer, gmailMime).get("gmail-message-1")).toEqual([
      {
        id: "composer-1",
        filename: "Size Chart.PNG",
        contentType: "image/png",
        size: "109878",
        url: "/api/files/composer/size-chart.png",
      },
    ]);
  });
});
