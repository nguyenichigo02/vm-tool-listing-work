import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("Gmail inbound attachment schema", () => {
  it("stores idempotent MIME parts and marks scanned Gmail links", () => {
    const schema = readFileSync("prisma/schema.prisma", "utf8");
    expect(schema).toContain("attachmentsScannedAt DateTime?");
    expect(schema).toContain("attachmentScanVersion Int");
    expect(schema).toContain("@@index([attachmentScanVersion, conversationId])");
    expect(schema).toContain("model GmailMessageAttachment");
    expect(schema).toContain("gmailMessageLinkId String");
    expect(schema).toMatch(/partPath\s+String/);
    expect(schema).toContain("@@unique([gmailMessageLinkId, partPath])");
    expect(schema).toContain('@@map("gmail_message_attachments")');
  });
});
