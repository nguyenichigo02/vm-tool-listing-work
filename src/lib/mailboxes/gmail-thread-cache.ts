import { hasUnresolvedInlineImageReference } from "./email-body-renderer";

export type GmailThreadCacheLink = {
  body?: string | null;
  attachmentsScannedAt?: Date | null;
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
  const needsAttachmentRepair = complete && links.some((link) => !link.attachmentsScannedAt);
  return {
    complete,
    needsRefresh:
      complete &&
      (needsAttachmentRepair || links.some((link) => hasUnresolvedInlineImageReference(link.body))),
    needsAttachmentRepair,
  };
}
