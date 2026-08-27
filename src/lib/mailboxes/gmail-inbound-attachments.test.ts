import { describe, expect, it, vi } from "vitest";
import { persistInboundGmailAttachments } from "./gmail-inbound-attachments";
import type { GmailMessageMetadata } from "./types";

function message(overrides: Partial<GmailMessageMetadata> = {}): GmailMessageMetadata {
  return {
    uid: BigInt(1),
    uidValidity: BigInt(2),
    gmailMessageId: "message-1",
    gmailThreadId: "thread-1",
    rfcMessageId: "<message-1@example.test>",
    internalDate: new Date("2026-08-21T18:53:37.000Z"),
    flags: ["\\Seen"],
    labels: ["\\Inbox"],
    ...overrides,
  };
}

function maryInput() {
  return {
    tenantId: "tenant-1",
    mailboxId: "mailbox-1",
    messages: [
      message({
        attachments: [
          {
            partPath: "2",
            filename: "1000003386.jpg",
            contentType: "image/jpeg",
            disposition: "attachment",
            contentId: "photo-1",
            bytes: Buffer.from("jpeg-one"),
          },
          {
            partPath: "3",
            filename: "1000003384.jpg",
            contentType: "image/jpeg",
            disposition: "attachment",
            contentId: "photo-2",
            bytes: Buffer.from("jpeg-two"),
          },
          {
            partPath: "4",
            filename: "1000003388.jpg",
            contentType: "image/jpeg",
            disposition: "attachment",
            contentId: "photo-3",
            bytes: Buffer.from("jpeg-three"),
          },
        ],
      }),
    ],
  };
}

function dependencies() {
  let attachmentId = 0;
  const rows = new Map<string, { id: string; state: string; storagePath: string | null }>();
  const links: Array<{
    id: string;
    gmailMessageId: string;
    direction: "INBOUND" | "OUTBOUND";
    conversationId: string;
  }> = [
    {
      id: "link-1",
      gmailMessageId: "message-1",
      direction: "INBOUND" as const,
      conversationId: "conversation-1",
    },
  ];
  return {
    rows,
    links,
    findMessageLinks: vi.fn(async () => links),
    upsertAttachment: vi.fn(
      async (input: {
        gmailMessageLinkId: string;
        partPath: string;
        state: string;
        storagePath: string | null;
      }) => {
        const key = `${input.gmailMessageLinkId}:${input.partPath}`;
        const existing = rows.get(key);
        if (existing) {
          existing.state = input.state;
          existing.storagePath = input.storagePath;
          return { id: existing.id };
        }
        const row = {
          id: `inbound-${++attachmentId}`,
          state: input.state,
          storagePath: input.storagePath,
        };
        rows.set(key, row);
        return { id: row.id };
      },
    ),
    updateAttachment: vi.fn(
      async (input: { id: string; state: string; storagePath: string | null }) => {
        const row = [...rows.values()].find((candidate) => candidate.id === input.id);
        if (row) {
          row.state = input.state;
          row.storagePath = input.storagePath;
        }
      },
    ),
    markLinkScanned: vi.fn(async () => undefined),
    putBuffer: vi.fn(
      async (_storagePath: string, _bytes: Buffer, _contentType: string) => undefined,
    ),
  };
}

describe("Gmail inbound attachment persistence", () => {
  it("persists Mary-shaped files and is idempotent by message and MIME part", async () => {
    const deps = dependencies();

    const first = await persistInboundGmailAttachments(maryInput(), deps);
    const second = await persistInboundGmailAttachments(maryInput(), deps);

    expect(first).toEqual({
      available: 3,
      rejected: 0,
      failed: 0,
      scannedMessageIds: ["message-1"],
    });
    expect(second).toEqual(first);
    expect(deps.upsertAttachment).toHaveBeenCalledTimes(6);
    expect(deps.putBuffer).toHaveBeenCalledTimes(6);
    expect(new Set(deps.putBuffer.mock.calls.map(([storagePath]) => storagePath)).size).toBe(3);
    expect(deps.markLinkScanned).toHaveBeenCalledTimes(2);
  });

  it("rejects files beyond count and byte limits without writing them", async () => {
    const deps = dependencies();
    const oversized = Buffer.alloc(15 * 1024 * 1024 + 1);
    const input = {
      ...maryInput(),
      messages: [
        message({
          attachments: [
            ...Array.from({ length: 10 }, (_, index) => ({
              partPath: String(index + 1),
              filename: `photo-${index}.jpg`,
              contentType: "image/jpeg",
              disposition: "attachment" as const,
              contentId: null,
              bytes: Buffer.from("small"),
            })),
            {
              partPath: "11",
              filename: "too-many.jpg",
              contentType: "image/jpeg",
              disposition: "attachment" as const,
              contentId: null,
              bytes: Buffer.from("small"),
            },
            {
              partPath: "12",
              filename: "too-large.jpg",
              contentType: "image/jpeg",
              disposition: "attachment" as const,
              contentId: null,
              bytes: oversized,
            },
          ],
        }),
      ],
    };

    const result = await persistInboundGmailAttachments(input, deps);

    expect(result).toMatchObject({
      available: 10,
      rejected: 2,
      failed: 0,
      scannedMessageIds: ["message-1"],
    });
    expect(deps.putBuffer).toHaveBeenCalledTimes(10);
  });

  it("leaves a failed storage write retryable and marks it available on retry", async () => {
    const deps = dependencies();
    deps.putBuffer.mockRejectedValueOnce(new Error("disk full"));

    const failed = await persistInboundGmailAttachments(maryInput(), deps);
    const repaired = await persistInboundGmailAttachments(maryInput(), deps);

    expect(failed).toMatchObject({ available: 2, rejected: 0, failed: 1, scannedMessageIds: [] });
    expect(repaired).toEqual({
      available: 3,
      rejected: 0,
      failed: 0,
      scannedMessageIds: ["message-1"],
    });
    expect(deps.markLinkScanned).toHaveBeenCalledOnce();
  });

  it("persists outbound MIME attachments and marks no-file messages scanned", async () => {
    const deps = dependencies();
    deps.links.push({
      id: "link-2",
      gmailMessageId: "sent-1",
      direction: "OUTBOUND",
      conversationId: "conversation-1",
    });

    const result = await persistInboundGmailAttachments(
      {
        tenantId: "tenant-1",
        mailboxId: "mailbox-1",
        messages: [
          message({ gmailMessageId: "message-1" }),
          message({
            gmailMessageId: "sent-1",
            attachments: [
              {
                partPath: "2",
                filename: "admin.png",
                contentType: "image/png",
                disposition: "attachment",
                contentId: null,
                bytes: Buffer.from("admin-image"),
              },
            ],
          }),
        ],
      },
      deps,
    );

    expect(result).toEqual({
      available: 1,
      rejected: 0,
      failed: 0,
      scannedMessageIds: ["message-1", "sent-1"],
    });
    expect(deps.putBuffer).toHaveBeenCalledOnce();
    expect(deps.putBuffer.mock.calls[0]?.[0]).toContain("sent-1");
    expect(deps.markLinkScanned).toHaveBeenCalledTimes(2);
    expect(deps.markLinkScanned).toHaveBeenCalledWith("link-2", expect.any(Date), 1);
  });
});
