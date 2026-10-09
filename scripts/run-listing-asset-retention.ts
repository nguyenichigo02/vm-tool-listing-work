import "../src/lib/env/standalone-worker-env";
import { runListingAssetRetention } from "@/lib/assets/listing-retention-cleanup";
import { isDesignUploadAssetKey } from "@/lib/assets/retention-policy";
import { prisma } from "@/lib/db";

// One-off listing asset retention run.
//   dry-run (default): npx tsx scripts/run-listing-asset-retention.ts
//   real purge:        npx tsx scripts/run-listing-asset-retention.ts --delete
//   inspect paths:     npx tsx scripts/run-listing-asset-retention.ts --debug-unclassified
// Extra: --max-designs N overrides LISTING_ASSET_RETENTION_MAX_DESIGNS_PER_RUN per batch.
// In delete mode the script follows continuationAfterId until no eligible designs remain.
async function main() {
  if (process.argv.includes("--debug-unclassified")) {
    await debugUnclassifiedDesignAssets();
    return;
  }

  const deleteMode = process.argv.includes("--delete");
  const mode = deleteMode ? "delete" : "dry-run";

  const maxDesignsArg = process.argv.indexOf("--max-designs");
  const maxDesigns =
    maxDesignsArg >= 0 ? Number.parseInt(process.argv[maxDesignsArg + 1] ?? "", 10) : undefined;
  if (maxDesigns !== undefined && (!Number.isInteger(maxDesigns) || maxDesigns < 1)) {
    throw new Error("--max-designs must be a positive integer");
  }

  if (deleteMode) {
    console.warn(
      "[ListingAssetRetention] DELETE MODE: originals, normalized PNGs and mockup renders " +
        "of eligible designs will be permanently removed.",
    );
  }

  const totals = {
    scannedDesigns: 0,
    eligibleDesigns: 0,
    purgedDesigns: 0,
    skippedDesigns: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    estimatedBytesToDelete: 0,
    estimatedThumbnailBytes: 0,
    providerVerifiedDesigns: 0,
    providerChecksDeferred: 0,
    deleteCandidates: 0,
    abandonedCandidates: 0,
    draftsDeleted: 0,
    draftsDeferred: 0,
    errors: 0,
  };
  const skipReasons: Record<string, number> = {};

  let afterDesignId: string | null = null;
  let batch = 0;
  for (;;) {
    batch++;
    const result = await runListingAssetRetention({
      mode,
      ...(maxDesigns ? { maxDesigns } : {}),
      ...(afterDesignId ? { afterDesignId } : {}),
    });
    totals.scannedDesigns += result.scannedDesigns;
    totals.eligibleDesigns += result.eligibleDesigns;
    totals.purgedDesigns += result.purgedDesigns;
    totals.skippedDesigns += result.skippedDesigns;
    totals.deletedFiles += result.deletedFiles;
    totals.deletedBytes += result.deletedBytes;
    totals.estimatedBytesToDelete += result.estimatedBytesToDelete;
    totals.estimatedThumbnailBytes += result.estimatedThumbnailBytes;
    totals.providerVerifiedDesigns += result.providerVerifiedDesigns;
    totals.providerChecksDeferred += result.providerChecksDeferred;
    totals.deleteCandidates += result.deleteCandidates;
    totals.abandonedCandidates += result.abandonedCandidates;
    totals.draftsDeleted += result.draftsDeleted;
    totals.draftsDeferred += result.draftsDeferred;
    totals.errors += result.errors;
    for (const [reason, count] of Object.entries(result.skipReasons)) {
      skipReasons[reason] = (skipReasons[reason] ?? 0) + count;
    }
    if (!result.continuationAfterId) break;
    afterDesignId = result.continuationAfterId;
    console.log(`batch ${batch} done; continuing after ${afterDesignId}`);
  }

  console.log(`\n=== Listing asset retention ${mode} (${batch} batch${batch > 1 ? "es" : ""}) ===`);
  console.log(`scanned:    ${totals.scannedDesigns}`);
  console.log(`eligible:   ${totals.eligibleDesigns}`);
  console.log(`skipped:    ${totals.skippedDesigns}`);
  console.log(`errors:     ${totals.errors}`);
  console.log(`provider verified:     ${totals.providerVerifiedDesigns}`);
  console.log(`provider deferred:     ${totals.providerChecksDeferred}`);
  console.log(`delete candidates:     ${totals.deleteCandidates}`);
  console.log(`abandoned candidates:  ${totals.abandonedCandidates}`);
  if (deleteMode) {
    console.log(`purged designs:        ${totals.purgedDesigns}`);
    console.log(`deleted files:         ${totals.deletedFiles}`);
    console.log(`deleted bytes:         ${formatBytes(totals.deletedBytes)}`);
    console.log(`wizard drafts deleted: ${totals.draftsDeleted}`);
    console.log(`wizard drafts deferred:${totals.draftsDeferred}`);
  } else {
    console.log(`est. bytes to delete:  ${formatBytes(totals.estimatedBytesToDelete)}`);
    console.log(`est. thumbnail bytes:  ${formatBytes(totals.estimatedThumbnailBytes)}`);
  }
  if (Object.keys(skipReasons).length > 0) {
    console.log("\nskip reasons:");
    for (const [reason, count] of Object.entries(skipReasons).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${reason}: ${count}`);
    }
  }
}

// Prints which design storagePath/previewPath shapes fall outside the owned-key
// patterns so the classifier can be extended instead of those designs being
// skipped forever as UNCLASSIFIED_DESIGN_ASSET.
async function debugUnclassifiedDesignAssets() {
  const shapes = new Map<string, { count: number; sample: string }>();
  for (const design of await prisma.design.findMany({
    where: { assetRetentionState: { in: ["RETAINED", "PURGING"] } },
    select: { id: true, storagePath: true, previewPath: true },
    orderBy: { id: "asc" },
  })) {
    for (const [kind, path] of [
      ["original", design.storagePath],
      ["preview", design.previewPath],
    ] as const) {
      if (!path) continue;
      if (isDesignUploadAssetKey(path, design.id, kind)) continue;
      const shape = path.replaceAll(design.id, "<id>").replace(/\.[^./]+$/, ".<ext>");
      const entry = shapes.get(`${kind} ${shape}`) ?? { count: 0, sample: path };
      entry.count++;
      shapes.set(`${kind} ${shape}`, entry);
    }
  }
  const sorted = [...shapes.entries()].sort((a, b) => b[1].count - a[1].count);
  console.log(`\n${sorted.reduce((sum, [, v]) => sum + v.count, 0)} unclassified design asset paths:`);
  for (const [shape, { count, sample }] of sorted.slice(0, 20)) {
    console.log(`  ${count}x ${shape}\n      e.g. ${sample}`);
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
    console.error("Run failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
