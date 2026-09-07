import { describe, expect, it } from "vitest";
import {
  COMPOSE_MAX_ATTACHMENT_BYTES,
  COMPOSE_MAX_TOTAL_ATTACHMENT_BYTES,
  composeAttachmentError,
  invalidComposeRecipient,
  parseComposeRecipients,
} from "./compose-message";

describe("compose message", () => {
  it("splits and deduplicates comma, semicolon, and whitespace separated recipients", () => {
    expect(
      parseComposeRecipients("One@example.com, two@example.com; ONE@example.com three@example.com"),
    ).toEqual(["One@example.com", "two@example.com", "three@example.com"]);
  });

  it("returns the first invalid recipient", () => {
    expect(invalidComposeRecipient(["valid@example.com", "not-an-email"])).toBe("not-an-email");
    expect(invalidComposeRecipient(["valid@example.com"])).toBeNull();
  });

  it("enforces per-file and aggregate attachment limits", () => {
    expect(
      composeAttachmentError([{ name: "large.pdf", size: COMPOSE_MAX_ATTACHMENT_BYTES + 1 }]),
    ).toContain("large.pdf");
    expect(
      composeAttachmentError([
        { name: "one.zip", size: COMPOSE_MAX_TOTAL_ATTACHMENT_BYTES / 2 + 1 },
        { name: "two.zip", size: COMPOSE_MAX_TOTAL_ATTACHMENT_BYTES / 2 + 1 },
      ]),
    ).toContain("25MB");
  });
});
