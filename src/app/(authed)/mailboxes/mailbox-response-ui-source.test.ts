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

  it("renders the current cycle state, including deferred Monday starts", () => {
    expect(source).toContain('responseState === "PENDING"');
    expect(source).toContain("startDeferred");
    expect(source).toContain("formatDeferredResponseStart");
    expect(source).toContain(`Starts \${weekday} \${hour}:\${minute}`);
    expect(source).toContain("Asia/Ho_Chi_Minh");
    expect(source).toContain("responseTimeBadgeDeferred");
    expect(source).toContain("responseTimeBadgePending");
    expect(source).toContain("!responsePending");
  });
});
