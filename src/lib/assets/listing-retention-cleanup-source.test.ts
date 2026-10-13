import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const cleanupSource = readFileSync(
  new URL("./design-retention-cleanup.ts", import.meta.url),
  "utf8",
);
const generationSource = readFileSync(new URL("../mockup/generation.ts", import.meta.url), "utf8");

describe("listing asset retention cleanup guards", () => {
  it("resumes PURGING designs even when the design row is no longer ACTIVE", () => {
    expect(cleanupSource).toMatch(/assetRetentionState:\s*"PURGING"/);
    expect(cleanupSource).toMatch(
      /assetPurge:\s*\{\s*is:\s*\{\s*track: "legacy",\s*sourceKeys:\s*\{\s*isEmpty: false\s*\}/,
    );
  });

  it("resumes an existing purge manifest without re-checking eligibility", () => {
    const resumeIndex = cleanupSource.indexOf("resuming");
    const blockCheckIndex = cleanupSource.indexOf("getRetentionBlockReason", resumeIndex);
    expect(resumeIndex).toBeGreaterThan(0);
    expect(cleanupSource).toMatch(/const resuming = Boolean\(existing\?\.sourceKeys\.length\)/);
    expect(cleanupSource).toMatch(/if \(!resuming\)/);
    expect(blockCheckIndex).toBeGreaterThan(resumeIndex);
  });

  it("creates mockup jobs under the retention advisory lock inside a transaction", () => {
    expect(generationSource).toMatch(/lockDesignAssetRetention\(tx, \[designId\]\)/);
    expect(generationSource).toMatch(/prisma\.\$transaction/);
    expect(generationSource).toMatch(/assetRetentionState:\s*"RETAINED"/);
    expect(generationSource).not.toMatch(/await prisma\.mockupJob\.create\(/);
  });

  it("renews the purge lease while generating thumbnails and writes them atomically", () => {
    const thumbnailsIndex = cleanupSource.indexOf("async function createListingThumbnails");
    const body = cleanupSource.slice(thumbnailsIndex);
    expect(body).toMatch(/await assertLease\(designId, leaseToken\)/);
    expect(body).toMatch(/\.tmp-\$\{randomUUID\(\)\}/);
    expect(body).toMatch(/await rename\(/);
  });

  it("never fetches remote sources during dry-run thumbnail preflight", () => {
    const preflightIndex = cleanupSource.indexOf("async function preflightListingThumbnails");
    const endIndex = cleanupSource.indexOf("async function sumStoredKeyBytes");
    const body = cleanupSource.slice(preflightIndex, endIndex);
    expect(body).not.toMatch(/fetch\(/);
    expect(body).toMatch(/if \(!isSafeStorageKey\(source\)\) continue/);
  });

  it("limits the render sweep to jobs owned by the evaluated design", () => {
    expect(cleanupSource).toMatch(/isMockupJobOwnedByDesign\(job, design\.id\)/);
    expect(cleanupSource).toMatch(/ownJobIds/);
  });

  it("routes stale non-success designs through the abandoned track", () => {
    expect(cleanupSource).toMatch(/ABANDONED_BLOCK_REASONS\.has\(blockReason\)/);
    expect(cleanupSource).toMatch(/getAbandonedPurgeBlockReason\(/);
    expect(cleanupSource).toMatch(/track = "abandoned"/);
    expect(cleanupSource).toMatch(/result\.abandonedCandidates\+\+/);
    // Abandoned purges skip provider readback and the no-images early return.
    expect(cleanupSource).toMatch(/track === "published" && visibleImages\.length === 0/);
    expect(cleanupSource).toMatch(/if \(track === "published"\) \{\s*const providerReason/);
  });

  it("persists the abandoned flag on the manifest and hard-deletes drafts on finalize", () => {
    expect(cleanupSource).toMatch(/purgeDrafts: input\.track === "abandoned"/);
    expect(cleanupSource).toMatch(/if \(owned\.purgeDrafts\)/);
    expect(cleanupSource).toMatch(/tx\.wizardDraft\.delete/);
    // A draft is only removed once every linked design is already PURGED.
    expect(cleanupSource).toMatch(/assetRetentionState: \{ not: "PURGED" \}/);
  });

  it("wipes the abandoned design's thumbnails instead of rebuilding them", () => {
    expect(cleanupSource).toMatch(
      /input\.track === "abandoned"\s*\?\s*new Map<string, string>\(\)/,
    );
    expect(cleanupSource).toMatch(/listDesignThumbnailKeys\(design\.id\)/);
    expect(cleanupSource).toMatch(/thumbnailsPendingDelete = draftsDeferred === 0/);
  });
});
