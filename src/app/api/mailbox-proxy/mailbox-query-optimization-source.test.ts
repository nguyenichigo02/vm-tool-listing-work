import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  "src/app/api/mailbox-proxy/[...path]/route.ts",
  "utf8",
);

describe("mailbox query optimization contract", () => {
  it("does not compute the unused status count response", () => {
    expect(source).not.toContain("statusCounts");
    expect(source).not.toContain('(["active", "pending", "closed"] as AppStatus[])');
  });

  it("fans in active UI counts and avoids loading every conversation for label deletion", () => {
    expect(source).toContain("prisma.conversationLabel.groupBy");
    expect(source).toContain("prisma.mailboxConversation.groupBy");
    expect(source).toContain("_count: { select: { conversations: true } }");
    expect(source).not.toContain("include: { conversations: true }");
  });

});
