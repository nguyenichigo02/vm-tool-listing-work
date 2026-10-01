import "dotenv/config";

import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { ShopifyClient } from "@/lib/shopify/client";
import { registerProductCreateWebhook, resolveWebhookBaseUrl } from "@/lib/webhooks/registration";

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const baseUrl = resolveWebhookBaseUrl();
  if (!baseUrl) throw new Error("NEXT_PUBLIC_APP_URL must be an https URL");

  const stores = await prisma.store.findMany({
    where: {
      deletedAt: null,
      credentials: { shopifyTokenEncrypted: { not: null } },
    },
    select: {
      id: true,
      name: true,
      shopifyDomain: true,
      credentials: { select: { shopifyTokenEncrypted: true } },
    },
  });

  for (const store of stores) {
    if (dryRun) {
      console.log(`[dry-run] ${store.name} → ${baseUrl}/api/webhooks/shopify/products`);
      continue;
    }
    const tokenEncrypted = store.credentials?.shopifyTokenEncrypted;
    if (!tokenEncrypted) continue;

    const client = new ShopifyClient(store.shopifyDomain, decrypt(tokenEncrypted));
    const result = await registerProductCreateWebhook(client, baseUrl);
    console.log(store.name, JSON.stringify(result));
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
