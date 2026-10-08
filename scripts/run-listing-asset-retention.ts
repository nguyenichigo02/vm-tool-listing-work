import "../src/lib/env/standalone-worker-env";
import { runListingAssetRetention } from "@/lib/assets/listing-retention-cleanup";
import { prisma } from "@/lib/db";

// One-off dry-run of the weekly listing asset retention sweep.
// Never deletes anything and never writes purge manifests — it only scans,
// verifies providers, and estimates what a real purge would remove.
// Run: npx tsx scripts/run-listing-asset-retention.ts [--max-designs N]
async function main() {
  const maxDesignsArg = process.argv.indexOf("--max-designs");
  const maxDesigns =
    maxDesignsArg >= 0 ? Number.parseInt(process.argv[maxDesignsArg + 1] ?? "", 10) : undefined;
  if (maxDesigns !== undefined && (!Number.isInteger(maxDesigns) || maxDesigns < 1)) {
    throw new Error("--max-designs must be a positive integer");
  }

  const result = await runListingAssetRetention({
    mode: "dry-run",
    ...(maxDesigns ? { maxDesigns } : {}),
  });

  console.log("\n=== Listing asset retention dry-run ===");
  console.log(`cutoff (publishedAt older than): ${result.cutoff}`);
  console.log(`scanned:    ${result.scannedDesigns}`);
  console.log(`eligible:   ${result.eligibleDesigns}`);
  console.log(`skipped:    ${result.skippedDesigns}`);
  console.log(`errors:     ${result.errors}`);
  console.log(`provider verified:     ${result.providerVerifiedDesigns}`);
  console.log(`provider deferred:     ${result.providerChecksDeferred}`);
  console.log(`delete candidates:     ${result.deleteCandidates}`);
  console.log(`est. bytes to delete:  ${formatBytes(result.estimatedBytesToDelete)}`);
  console.log(`est. thumbnail bytes:  ${formatBytes(result.estimatedThumbnailBytes)}`);
  if (Object.keys(result.skipReasons).length > 0) {
    console.log("\nskip reasons:");
    for (const [reason, count] of Object.entries(result.skipReasons).sort(
      (a, b) => b[1] - a[1],
    )) {
      console.log(`  ${reason}: ${count}`);
    }
  }
  if (result.continuationAfterId) {
    console.log(`\nhit max-designs cap; more eligible designs remain after ${result.continuationAfterId}`);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(2)} ${units[unit]}`;
}

main()
  .catch((error) => {
    console.error("Dry-run failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
