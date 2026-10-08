import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const cleanupSource = readFileSync(
  new URL("./listing-retention-cleanup.ts", import.meta.url),
  "utf8",
);
const generationSource = readFileSync(
  new URL("../mockup/generation.ts", import.meta.url),
  "utf8",
);

describe("listing asset retention cleanup guards", () => {
  it("resumes PURGING designs even when the design row is no longer ACTIVE", () => {
    expect(cleanupSource).toMatch(/assetRetentionState:\s*"PURGING"/);
    expect(cleanupSource).toMatch(/OR:\s*\[/);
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
});
