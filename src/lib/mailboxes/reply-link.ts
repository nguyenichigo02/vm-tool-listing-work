export const REPLY_LINK_HREF_PATTERN = /^(?:https?:|mailto:)/i;

export interface ReplyLinkInsertContent {
  type: "text";
  text: string;
  marks: Array<{
    type: "link";
    attrs: {
      href: string;
      target: "_blank";
      rel: "noopener noreferrer";
    };
  }>;
}

export function createReplyLinkInsertContent(input: {
  text: string;
  href: string;
}): ReplyLinkInsertContent {
  const text = input.text.trim();
  if (!text) throw new Error("reply_link_text_required");

  const href = input.href.trim();
  if (!REPLY_LINK_HREF_PATTERN.test(href)) throw new Error("reply_link_url_invalid");

  return {
    type: "text",
    text,
    marks: [
      {
        type: "link",
        attrs: {
          href,
          target: "_blank",
          rel: "noopener noreferrer",
        },
      },
    ],
  };
}
