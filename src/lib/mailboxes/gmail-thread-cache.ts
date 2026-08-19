import { hasUnresolvedInlineImageReference } from "./email-body-renderer";

export type GmailThreadCacheLink = {
  body?: string | null;
};

export type GmailThreadCacheInspection = {
  complete: boolean;
  needsRefresh: boolean;
};

export function inspectGmailThreadCache(
  links: GmailThreadCacheLink[],
  expectedCount: number | null | undefined,
): GmailThreadCacheInspection {
  const complete = links.length > 0 && (!expectedCount || links.length >= expectedCount);
  return {
    complete,
    needsRefresh: complete && links.some((link) => hasUnresolvedInlineImageReference(link.body)),
  };
}
