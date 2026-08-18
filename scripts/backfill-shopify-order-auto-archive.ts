import "dotenv/config";
import { pathToFileURL } from "node:url";
import { prisma } from "@/lib/db";
import {
  parseShopifyOrderAutoArchiveBackfillArgs,
  runShopifyOrderAutoArchiveBackfill,
} from "@/lib/mailboxes/shopify-order-auto-archive-backfill";

export async function main(argv = process.argv.slice(2)) {
  const options = parseShopifyOrderAutoArchiveBackfillArgs(argv);
  const summary = await runShopifyOrderAutoArchiveBackfill(options);
  console.log(JSON.stringify(summary));
  return summary;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
