import "dotenv/config";
import { pathToFileURL } from "node:url";

import { prisma } from "@/lib/db";
import { enqueueInkhubBackfillSync } from "@/lib/inkhub/queue";
import {
  enqueueInkhubCostBackfill,
  parseInkhubCostBackfillArgs,
} from "@/lib/inkhub/backfill-cli";

export async function main(argv = process.argv.slice(2)) {
  const options = parseInkhubCostBackfillArgs(argv);
  const result = await enqueueInkhubCostBackfill(options, {
    findStores: ({ tenantId, storeId }) =>
      prisma.store.findMany({
        where: {
          tenantId,
          deletedAt: null,
          inkhubShopId: { not: null },
          ...(storeId ? { id: storeId } : {}),
        },
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true, inkhubShopId: true },
      }),
    enqueue: (input) => enqueueInkhubBackfillSync(input),
  });

  const mode = result.dryRun ? "dry-run" : "enqueue";
  console.log(
    JSON.stringify(
      {
        mode,
        tenantId: options.tenantId,
        storeId: options.storeId,
        from: options.fromDate,
        to: options.toDate,
        targets: result.targets,
        jobs: result.jobs,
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
        "[InkhubCostBackfill] failed:",
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
