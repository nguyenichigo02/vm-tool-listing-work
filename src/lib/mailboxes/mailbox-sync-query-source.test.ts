import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("src/lib/mailboxes/sync.ts", "utf8");

describe("mailbox sync query fan-in contract", () => {
  it("uses one batch message-link query for touched conversations", () => {
    expect(source).toContain("conversationId: { in: [...touchedConversationIds] }");
    expect(source).toContain("orderBy: [");
  });

  it("does not perform the redundant pre-transaction Gmail link lookup", () => {
    expect(source).not.toContain("const existingLink = await prisma.gmailMessageLink.findUnique");
  });
});
