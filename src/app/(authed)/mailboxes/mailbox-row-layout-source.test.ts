import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("src/app/(authed)/mailboxes/MailboxesClient.tsx", "utf8");

describe("mailbox conversation row layout", () => {
  it("renders labels between the sender and subject like Gmail", () => {
    const rowMarkup = source.slice(
      source.indexOf('className="mailbox-conversation-row__body"'),
      source.indexOf('className="mailbox-conversation-row__side"'),
    );

    expect(rowMarkup.indexOf('className="mailbox-conversation-row__sender"')).toBeLessThan(
      rowMarkup.indexOf('className="mailbox-conversation-row__labels"'),
    );
    expect(rowMarkup.indexOf('className="mailbox-conversation-row__labels"')).toBeLessThan(
      rowMarkup.indexOf('className="mailbox-conversation-row__subject"'),
    );
  });

  it("uses Gmail-like compact row and label proportions", () => {
    expect(source).toContain("minHeight: 48");
    expect(source).toContain('padding: "6px 14px"');
    expect(source).toContain(
      'gridTemplateColumns: "minmax(170px, 220px) minmax(0, max-content) minmax(0, 1fr)"',
    );
    expect(source).toContain('padding: "1px 6px"');
    expect(source).toContain('lineHeight: "18px"');
  });
});
