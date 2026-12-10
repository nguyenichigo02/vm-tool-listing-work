import { describe, expect, it } from "vitest";
import { buildEmailFrameDocument, decodeHtmlEntities } from "./email-body-renderer";

describe("email body renderer document", () => {
  it("strips invisible HTML entities and truncated trailing &zwnj; in previews", () => {
    expect(
      decodeHtmlEntities("very small &zwnj; &zwnj; &zwnj; &z...")
        .replace(/\s+/g, " ")
        .trim(),
    ).toBe("very small");
  });
  it("wraps rendered html in a constrained readable container", () => {
    const doc = buildEmailFrameDocument("<table><tr><td>Hello</td></tr></table>");
    expect(doc).toContain('class="mail-root"');
    expect(doc).toContain("max-width: none");
    expect(doc).toContain("width: 100% !important");
    expect(doc).toContain("overflow-wrap: anywhere");
  });

  it("collapses Gmail quoted history behind an ellipsis control", () => {
    const doc = buildEmailFrameDocument(
      '<div>Newest reply</div><div class="gmail_quote">Older message</div>',
      { collapseQuotes: true },
    );

    expect(doc).toContain('<details class="mail-quoted-history">');
    expect(doc).toContain('<summary aria-label="Show quoted text">...</summary>');
    expect(doc).toContain('<div class="gmail_quote">Older message</div></details>');
  });
});
