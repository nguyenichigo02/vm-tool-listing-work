import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function functionBody(source: string, name: string) {
  const start = source.indexOf(`async function ${name}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = source.indexOf("\nasync function ", start + 1);
  return source.slice(start, next === -1 ? undefined : next);
}

describe("mailbox response proxy hooks", () => {
  const source = readFileSync("src/app/api/mailbox-proxy/[...path]/route.ts", "utf8");
  const replyJobSource = readFileSync("src/lib/mailboxes/reply-job.ts", "utf8");

  it("updates response metrics only after outbound Gmail link persistence", () => {
    const body = functionBody(replyJobSource, "persistMailboxReply");

    expect(body).toContain("mailboxResponseMetrics.recordAdminReply");
    expect(body).toContain("html: preparedReply.html");
    expect(body).toContain("contentType: preparedReply.contentType");
    expect(body).toContain("latestMessagePreview: summarizeMessagePreview(preparedReply.text");
    expect(body.indexOf("prisma.gmailMessageLink.create")).toBeLessThan(
      body.indexOf("mailboxResponseMetrics.recordAdminReply"),
    );
    expect(body).toContain("actorUserId");
    expect(body).toContain("const repliedAt = sent.internalDate");
    expect(body).toContain("repliedAt,");
    expect(body).toContain("adminReplyMessageLinkId: outboundLink.id");
    expect(replyJobSource).toContain("prepareReplyContent");
  });

  it("replays Gmail repair events chronologically with durable source links", () => {
    expect(source).toContain("for (const message of ordered)");
    expect(source).toContain("customerMessageLinkId: sourceLinkId");
    expect(source).toContain("adminReplyMessageLinkId: sourceLinkId");
    expect(source).not.toContain("const inbound = ordered.find");
    expect(source).not.toContain("const latestReply = [...ordered].reverse().find");
  });

  it("exposes summary and overdue response metric proxy routes", () => {
    expect(source).toContain('proxyPath === "/response-metrics/summary"');
    expect(source).toContain('proxyPath === "/response-metrics/overdue"');
    expect(source).toContain("handleResponseMetricSummary");
    expect(source).toContain("handleOverdueResponseMetrics");
    expect(source).toContain("serializeOverdueResponseMetric");
    expect(source).toContain("dateRange(request.nextUrl.searchParams)");
    expect(source).toContain("parseRangeBoundary");
    expect(source).toContain("value.includes(\"T\")");
    expect(source).toContain("buildResponseSummary");
    expect(source).toContain("currentCycle:");
    expect(source).toContain("customerMessageAt: true");
    expect(source).toContain("startDeferred");
    expect(source).toContain("MAILBOX_RESPONSE_TIME_ZONE");
  });

  it("keeps overdue count scoped to active Inbox conversations", () => {
    const service = readFileSync("src/lib/mailboxes/response-metrics.ts", "utf8");

    expect(service).toContain('status: "active"');
    expect(service).toContain('type: "INBOX"');
  });
});
