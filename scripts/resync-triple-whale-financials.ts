import { pathToFileURL } from "node:url";

import "dotenv/config";

import { prisma } from "@/lib/db";
import {
  parseTripleWhaleRepairOptions,
  runTripleWhaleRepair,
} from "@/lib/triple-whale/repair";
import { syncStoreRange } from "@/lib/triple-whale/sync";

function calendarDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export async function main(args = process.argv.slice(2)) {
  const options = parseTripleWhaleRepairOptions(args);
  const result = await runTripleWhaleRepair(options, {
    listCredentials: async (tenantId) => {
      const credentials = await prisma.tripleWhaleCredential.findMany({
        where: { tenantId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          customName: true,
          shopDomain: true,
          syncFromDate: true,
          dailyStats: {
            orderBy: { date: "asc" },
            take: 1,
            select: { date: true },
          },
        },
      });
      return credentials.map((credential) => ({
        id: credential.id,
        customName: credential.customName,
        shopDomain: credential.shopDomain,
        syncFromDate: calendarDate(credential.syncFromDate),
        earliestStoredDate: credential.dailyStats[0]
          ? calendarDate(credential.dailyStats[0].date)
          : null,
      }));
    },
    syncRange: async (input) => {
      console.log(
        `[TripleWhaleRepair] Syncing ${input.credentialId} ${input.from} through ${input.to}`,
      );
      await syncStoreRange(input);
    },
  });

  console.log(
    JSON.stringify(
      {
        mode: options.apply ? "apply" : "dry-run",
        tenantId: options.tenantId,
        to: options.to,
        shops: result.shops.map(({ customName, shopDomain, from, to, chunks }) => ({
          customName,
          shopDomain,
          from,
          to,
          chunks,
        })),
        totalShops: result.shops.length,
        totalChunks: result.totalChunks,
        applied: result.applied,
      },
      null,
      2,
    ),
  );
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((error) => {
      console.error(
        "[TripleWhaleRepair] failed:",
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
