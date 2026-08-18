export function normalizeShopifyStoreName(value: string): string {
  const normalized = value.normalize("NFKC").trim();
  if (!normalized) throw new Error("shopify_store_name_missing");
  return normalized;
}
