import type { PrintifyClient, PrintifyProductResponse } from "@/lib/printify/client";

type UnpublishClient = Pick<PrintifyClient, "unpublishProduct" | "getProduct">;

export type UnpublishUntilUnlinkedResult = {
  unlinked: boolean;
  attempts: number;
};

export function isPrintifyProductLinked(
  product: Pick<PrintifyProductResponse, "external">,
): boolean {
  const external = product.external;
  if (Array.isArray(external)) return external.some((entry) => Boolean(entry?.id));
  return Boolean(external?.id);
}

/**
 * Printify answers 200 to unpublish even while its own publish is still finishing; it then
 * re-links the product and later edits on Printify can push its default images to Shopify again.
 * So we confirm the link is gone and retry a few times instead of trusting the first 200.
 */
export async function unpublishPrintifyUntilUnlinked(input: {
  client: UnpublishClient;
  shopId: number;
  productId: string;
  maxAttempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<UnpublishUntilUnlinkedResult> {
  const maxAttempts = input.maxAttempts ?? 3;
  const delayMs = input.delayMs ?? 15_000;
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await input.client.unpublishProduct(input.shopId, input.productId);
    await sleep(delayMs);
    const product = await input.client.getProduct(input.shopId, input.productId);
    if (!isPrintifyProductLinked(product)) return { unlinked: true, attempts: attempt };
  }
  return { unlinked: false, attempts: maxAttempts };
}
