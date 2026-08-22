import { describe, expect, it } from "vitest";
import { createReplyLinkInsertContent } from "./reply-link";

describe("reply link content", () => {
  it("builds a linked custom display text", () => {
    expect(
      createReplyLinkInsertContent({
        text: "Tuyền",
        href: "https://example.com/tuyen",
      }),
    ).toEqual({
      type: "text",
      text: "Tuyền",
      marks: [
        {
          type: "link",
          attrs: {
            href: "https://example.com/tuyen",
            target: "_blank",
            rel: "noopener noreferrer",
          },
        },
      ],
    });
  });

  it("rejects an invalid link URL", () => {
    expect(() =>
      createReplyLinkInsertContent({ text: "Tuyền", href: "javascript:alert(1)" }),
    ).toThrow("reply_link_url_invalid");
  });

  it("rejects an empty display text", () => {
    expect(() =>
      createReplyLinkInsertContent({ text: "   ", href: "https://example.com" }),
    ).toThrow("reply_link_text_required");
  });
});
