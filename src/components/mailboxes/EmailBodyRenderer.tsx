"use client";

import type { CSSProperties } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildEmailFrameDocument,
  htmlToReadableText,
  isHtmlEmail,
  sanitizeEmailHtml,
} from "@/lib/mailboxes/email-body-renderer";

export type EmailBodyViewMode = "rendered" | "plain" | "source";

interface Props {
  body: string;
  contentType: string;
  showImages?: boolean;
  mode?: EmailBodyViewMode;
  compact?: boolean;
  collapseQuotes?: boolean;
}

export function EmailBodyRenderer({
  body,
  contentType,
  showImages = true,
  mode = "rendered",
  compact = false,
  collapseQuotes,
}: Props) {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const minimumFrameHeight = compact ? 64 : 220;
  const [frameHeight, setFrameHeight] = useState(minimumFrameHeight);
  const html = isHtmlEmail(contentType, body);
  const sanitizedHtml = useMemo(() => sanitizeEmailHtml(body, showImages), [body, showImages]);
  const readableText = useMemo(() => (html ? htmlToReadableText(body) : body), [body, html]);
  const shouldCollapseQuotes = collapseQuotes ?? compact;
  const frameDocument = useMemo(
    () => buildEmailFrameDocument(sanitizedHtml, { collapseQuotes: shouldCollapseQuotes }),
    [sanitizedHtml, shouldCollapseQuotes],
  );

  useEffect(() => {
    if (mode !== "rendered" || !html) return;
    const frame = frameRef.current;
    if (!frame) return;

    const resize = () => {
      const mailRoot = frame.contentDocument?.querySelector<HTMLElement>(".mail-root");
      const nextHeight = Math.max(
        mailRoot?.scrollHeight ?? 0,
        mailRoot?.offsetHeight ?? 0,
        minimumFrameHeight,
      );
      setFrameHeight(Math.max(minimumFrameHeight, Math.min(nextHeight, 12000)));
    };

    let resizeObserver: ResizeObserver | null = null;
    const observeFrame = () => {
      resize();
      const mailRoot = frame.contentDocument?.querySelector<HTMLElement>(".mail-root");
      if (!mailRoot) return;
      resizeObserver?.disconnect();
      resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(mailRoot);
    };

    const timer = window.setTimeout(observeFrame, 80);
    frame.addEventListener("load", observeFrame);
    return () => {
      window.clearTimeout(timer);
      resizeObserver?.disconnect();
      frame.removeEventListener("load", observeFrame);
    };
  }, [html, minimumFrameHeight, mode]);

  if (mode === "source") {
    return <pre style={sourceBlock}>{body}</pre>;
  }

  if (mode === "plain" || !html) {
    return <div style={compact ? compactPlainBlock : plainBlock}>{readableText}</div>;
  }

  return (
    <iframe
      ref={frameRef}
      title="Email body"
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      scrolling="no"
      srcDoc={frameDocument}
      style={{ ...emailFrame, minHeight: minimumFrameHeight, height: frameHeight }}
    />
  );
}

const plainBlock: CSSProperties = {
  padding: 16,
  color: "#101828",
  fontSize: 14,
  lineHeight: 1.6,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

const compactPlainBlock: CSSProperties = {
  ...plainBlock,
  padding: "12px 14px",
  lineHeight: 1.5,
};

const sourceBlock: CSSProperties = {
  ...plainBlock,
  margin: 0,
  maxHeight: 420,
  overflow: "auto",
  background: "#0f172a",
  color: "#e5e7eb",
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  fontSize: 12,
};

const emailFrame: CSSProperties = {
  display: "block",
  width: "100%",
  border: 0,
  background: "#fff",
  overflow: "hidden",
};
