import { hasUnresolvedInlineImageReference } from "./email-body-renderer";
import { GMAIL_ATTACHMENT_SCAN_VERSION } from "./gmail-attachment-scan-policy";

export type GmailThreadCacheLink = {
  fromEmail?: string | null;
  body?: string | null;
  attachmentsScannedAt?: Date | null;
  attachmentScanVersion?: number;
};

export type GmailThreadCacheInspection = {
  complete: boolean;
  needsRefresh: boolean;
  needsAttachmentRepair: boolean;
};

export function inspectGmailThreadCache(
  links: GmailThreadCacheLink[],
  expectedCount: number | null | undefined,
): GmailThreadCacheInspection {
  const complete = links.length > 0 && (!expectedCount || links.length >= expectedCount);
  const needsAttachmentRepair =
    complete &&
    links.some(
      (link) =>
        !link.attachmentsScannedAt ||
        (link.attachmentScanVersion ?? 0) < GMAIL_ATTACHMENT_SCAN_VERSION,
    );
  return {
    complete,
    needsRefresh:
      complete &&
      (needsAttachmentRepair ||
        links.some((link) => link.fromEmail === null) ||
        links.some((link) => hasUnresolvedInlineImageReference(link.body))),
    needsAttachmentRepair,
  };
}
