import sanitizeHtml from "sanitize-html";

const BLOCK_TAG_PATTERN =
  /<\/?(address|article|aside|blockquote|br|div|dl|dt|dd|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)\b[^>]*>/gi;

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

const HTML_ENTITY_PATTERN = /&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z][a-z0-9]+));/gi;

export function normalizeContentType(contentType: string | null | undefined): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

export function isHtmlEmail(contentType: string | null | undefined, body: string): boolean {
  const normalized = normalizeContentType(contentType);
  if (normalized === "text/plain") return false;

  return normalized === "text/html" || /<\/?[a-z][\s\S]*>/i.test(body);
}

export function decodeHtmlEntities(value: string): string {
  const decoded = value.replace(
    HTML_ENTITY_PATTERN,
    (
      entity,
      hexadecimal: string | undefined,
      decimal: string | undefined,
      named: string | undefined,
    ) => {
      if (named) return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? entity;

      const codePoint = Number.parseInt(hexadecimal ?? decimal ?? "", hexadecimal ? 16 : 10);
      if (
        !Number.isInteger(codePoint) ||
        codePoint <= 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return entity;
      }
      return String.fromCodePoint(codePoint);
    },
  );

  return decoded.replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "");
}

export function htmlToReadableText(html: string): string {
  const withoutBoilerplate = html.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, "");
  const withoutQuote = withoutBoilerplate
    .replace(/<(div|blockquote)\b[^>]*class=["'][^"']*\bgmail_quote\b[^"']*["'][\s\S]*$/i, "")
    .trim();
  const toText = (value: string) =>
    decodeHtmlEntities(value.replace(BLOCK_TAG_PATTERN, "\n").replace(/<[^>]+>/g, ""))
      .replace(/\n[ \t]+/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  return toText(withoutQuote) || toText(withoutBoilerplate);
}

export function sanitizeEmailHtml(html: string, showImages = true): string {
  const layoutAttributes = showImages ? ["style"] : [];

  return sanitizeHtml(html, {
    allowedTags: [
      "a",
      "abbr",
      "address",
      "b",
      "blockquote",
      "br",
      "caption",
      "code",
      "col",
      "colgroup",
      "div",
      "em",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "hr",
      "i",
      "li",
      "ol",
      "p",
      "pre",
      "span",
      "strong",
      "table",
      "tbody",
      "td",
      "tfoot",
      "th",
      "thead",
      "tr",
      "u",
      "ul",
      ...(showImages ? ["img"] : []),
    ],
    allowedAttributes: {
      a: ["href", "name", "target", "rel", "title"],
      img: showImages ? ["src", "alt", "title", "width", "height"] : [],
      table: [
        "align",
        "border",
        "cellpadding",
        "cellspacing",
        "role",
        "width",
        ...layoutAttributes,
      ],
      td: ["align", "colspan", "rowspan", "width", ...layoutAttributes],
      th: ["align", "colspan", "rowspan", "width", ...layoutAttributes],
      div: layoutAttributes,
      p: layoutAttributes,
      span: layoutAttributes,
      "*": ["class", "title"],
    },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: {
      img: ["http", "https", "cid", "data"],
    },
    transformTags: {
      a: (_tagName, attribs) => ({
        tagName: "a",
        attribs: {
          ...attribs,
          target: "_blank",
          rel: "noopener noreferrer",
        },
      }),
    },
    disallowedTagsMode: "discard",
    parseStyleAttributes: false,
  });
}

export function buildEmailFrameDocument(html: string): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <base target="_blank">
  <style>
    html, body { margin: 0; padding: 0; background: #ffffff; color: #111827; width: 100%; max-width: 100%; overflow-x: hidden; overflow-y: visible; }
    body { font: 14px/1.65 Arial, Helvetica, sans-serif; overflow-wrap: anywhere; word-break: break-word; }
    .mail-root {
      width: 100%;
      max-width: none;
      margin: 0;
      background: #fff;
      padding: 18px 20px 24px;
      box-sizing: border-box;
      overflow-x: hidden;
    }
    img { max-width: 100% !important; height: auto !important; }
    table { max-width: 100% !important; table-layout: auto !important; }
    td, th, div, p, span, pre, blockquote { max-width: 100% !important; overflow-wrap: anywhere; word-break: break-word; }
    [style*="width"] { max-width: 100% !important; box-sizing: border-box; }
    body, body * { max-width: 100%; box-sizing: border-box; }
    pre { white-space: pre-wrap !important; }
    body * { box-sizing: border-box; }
    a { color: #0b57d0; }
  </style>
</head>
<body><div class="mail-root">${html}</div></body>
</html>`;
}
