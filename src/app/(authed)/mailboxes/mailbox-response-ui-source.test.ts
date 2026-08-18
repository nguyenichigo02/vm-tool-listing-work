import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("mailbox response metric UI", () => {
  const source = readFileSync("src/app/(authed)/mailboxes/MailboxesClient.tsx", "utf8");
  const navSource = readFileSync("src/app/(authed)/AuthedShell.tsx", "utf8");

  it("opens response metrics from the mailbox header instead of a sidebar route", () => {
    expect(navSource).not.toContain("/mailbox-response-metrics");
    expect(source).toContain("ResponseMetricsModal");
    expect(source).toContain("BarChart3");
    expect(source).toContain("Response metrics");
  });

  it("loads date-filtered response metrics through mailbox proxy", () => {
    expect(source).toContain("/api/mailbox-proxy/response-metrics/summary");
    expect(source).toContain("DatePickerField");
    expect(source).toContain("Last 24 hours");
    expect(source).toContain("Last 30 days");
    expect(source).toContain("Avg response time");
    expect(source).toContain("completed response cycles");
    expect(source).toContain("Total response cycles");
    expect(source).toContain("SLA-breached cycles");
    expect(source).not.toContain("Export CSV");
    expect(source).not.toContain("distribution");
  });

  it("shows response duration only after an admin reply completes the cycle", () => {
    expect(source).toContain("const responseAge = conversation.responseMetric?.latestAdminReplyAt");
    expect(source).toContain("? conversation.responseMetric.responseDurationMs");
    expect(source).toContain("{responseAge != null ? (");
    expect(source).not.toContain("ageSince(responseMetric.responseStartedAt, relativeTimeNow)");
    expect(source).not.toContain("responseTimeBadgePending");
    expect(source).not.toContain("responseTimeBadgeDeferred");
    expect(source).not.toContain("Current response cycle is pending");
  });
});
