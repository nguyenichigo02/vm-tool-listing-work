import { describe, expect, it } from "vitest";
import { inspectGmailThreadCache } from "../src/lib/mailboxes/gmail-thread-cache";

describe("Gmail thread cache inspection", () => {
  it("keeps a complete cache as a fallback while requesting inline-image refresh", () => {
    expect(inspectGmailThreadCache([
      { body: '<img src="cid:image0.jpeg">' },
      { body: "<p>reply</p>" },
    ], 2)).toEqual({ complete: true, needsRefresh: true });
  });

  it("accepts a complete cache whose inline images are already resolved", () => {
    expect(inspectGmailThreadCache([
      { body: '<img src="data:image/png;base64,abc">' },
    ], 1)).toEqual({ complete: true, needsRefresh: false });
  });

  it("does not treat an incomplete cache as a safe display fallback", () => {
    expect(inspectGmailThreadCache([
      { body: "<p>only one</p>" },
    ], 2)).toEqual({ complete: false, needsRefresh: false });
  });
});
