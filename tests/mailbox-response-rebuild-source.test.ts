import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("mailbox response metric rebuild script", () => {
  const script = readFileSync("scripts/rebuild-mailbox-response-metrics.ts", "utf8");
  const service = readFileSync("src/lib/mailboxes/response-metrics.ts", "utf8");

  it("supports dry-run by default and explicit write mode", () => {
    expect(script).toContain('import "dotenv/config"');
    expect(script).toContain("--dry-run");
    expect(script).toContain("--write");
    expect(script).toContain("--mailbox-id=");
    expect(script).toContain("--batch-size=");
    expect(script).toContain("--cursor=");
    expect(script).toContain("--limit=");
    expect(script).toContain("dryRun,");
    expect(script).toContain("Dry-run is the default");
    expect(script).toContain("mailboxResponseMetrics.rebuild");
    expect(script).toContain("prisma.$disconnect()");
  });

  it("replays stored links chronologically through the shared cycle service", () => {
    expect(service).toContain("prisma.mailboxConversation.findMany");
    expect(service).toContain("responseCycles");
    expect(service).toContain("replayResponseCycleEvents");
    expect(service).toContain("recordCustomerMessage");
    expect(service).toContain("customerMessageLinkId: event.sourceId");
    expect(service).toContain("recordAdminReply");
    expect(service).toContain("adminReplyMessageLinkId: event.sourceId");
    expect(service).toContain('orderBy: [{ gmailInternalDate: "asc" }, { createdAt: "asc" }, { id: "asc" }]');
    expect(service).toContain('direction: { in: ["INBOUND", "OUTBOUND"] }');
    expect(service).toContain('event.direction === "INBOUND"');
    expect(service).toContain("gmailInternalDate");
    expect(service).toContain("created");
    expect(service).toContain("completed");
    expect(service).toContain("pending");
    expect(service).toContain("failures");
    expect(service).toContain("input.dryRun");
    expect(service).toContain("prisma.$transaction");
    expect(service).not.toContain("createGmailAdapter");
    expect(service).not.toContain("getDecryptedAppPassword");
    expect(service).not.toContain("fetchThreadMessages");
  });
});
