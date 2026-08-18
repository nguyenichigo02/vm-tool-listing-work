export type ShopifyOrderSubjectMatch = {
  orderReference: string;
};

export function matchShopifyOrderSubject(
  subject: string | null | undefined,
  shopifyStoreName: string | null | undefined,
): ShopifyOrderSubjectMatch | null {
  const canonicalName = shopifyStoreName?.normalize("NFKC").trim();
  const normalizedSubject = subject?.normalize("NFKC").trimStart();
  if (!canonicalName || !normalizedSubject) return null;

  const prefix = `[${canonicalName}] Order #`;
  if (!normalizedSubject.startsWith(prefix)) return null;

  const remainder = normalizedSubject.slice(prefix.length);
  const orderReference = /^([^\s]+)(?:\s|$)/.exec(remainder)?.[1];
  return orderReference ? { orderReference } : null;
}

export function shopifyOrderThreadIds(
  messages: ReadonlyArray<{ gmailThreadId: string; subject?: string | null }>,
  shopifyStoreName: string | null | undefined,
): Set<string> {
  return new Set(
    messages
      .filter((message) => matchShopifyOrderSubject(message.subject, shopifyStoreName))
      .map((message) => message.gmailThreadId)
      .filter(Boolean),
  );
}

export function shopifyOrderAutoArchiveEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.MAILBOX_SHOPIFY_ORDER_AUTO_ARCHIVE_DISABLED !== "true";
}
