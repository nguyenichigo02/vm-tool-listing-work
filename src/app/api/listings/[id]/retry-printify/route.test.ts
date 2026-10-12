import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    $executeRaw: vi.fn(),
    wizardDraftDesign: { findMany: vi.fn() },
    wizardDraft: { findUnique: vi.fn(), count: vi.fn() },
    design: { findMany: vi.fn() },
    listing: { findFirst: vi.fn(), update: vi.fn() },
    publishAttempt: { create: vi.fn(), update: vi.fn() },
    publishJob: { createMany: vi.fn(), updateMany: vi.fn() },
    publishOutbox: { create: vi.fn() },
  };
  return { tx, transaction: vi.fn(), session: vi.fn(), acquire: vi.fn(), release: vi.fn() };
});
vi.mock("@/lib/assets/retention-lock", () => ({
  lockDesignAssetRetention: vi.fn(),
  lockWizardAssetRetention: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ prisma: { $transaction: mocks.transaction } }));
vi.mock("@/lib/auth/session", () => ({ validateSession: mocks.session }));
vi.mock("@/lib/publish/listing-lock", () => ({ acquireListingPublishLock: mocks.acquire }));

import { MerchantAccountLockUnavailableError } from "@/lib/publish/merchant-account-lock";
import { POST } from "./route";

const context = { params: Promise.resolve({ id: "hoodie" }) };
function listing(overrides: Record<string, unknown> = {}) {
  return {
    id: "hoodie",
    tenantId: "tenant",
    wizardDraftId: "draft",
    status: "PARTIAL_FAILURE",
    activePublishAttemptId: null,
    printifyProductId: "existing-printify-id",
    shopifyProductId: null,
    store: { printifyShop: { salesChannel: "shopify", disconnected: false } },
    publishAttempts: [{ id: "old-attempt", attemptNo: 1 }],
    publishJobs: [
      { stage: "PRINTIFY", status: "SUCCEEDED", publishAttemptId: "old-attempt", progressData: {} },
      { stage: "SHOPIFY", status: "FAILED", publishAttemptId: "old-attempt", progressData: {} },
    ],
    ...overrides,
  };
}
async function post() {
  return POST(
    new Request("http://localhost/api/listings/hoodie/retry-printify", { method: "POST" }),
    context,
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.tx.wizardDraftDesign.findMany.mockResolvedValue([]);
  mocks.tx.wizardDraft.findUnique.mockResolvedValue({ designId: "design" });
  mocks.tx.wizardDraft.count.mockResolvedValue(1);
  mocks.tx.design.findMany.mockResolvedValue([{ assetRetentionState: "RETAINED" }]);
  mocks.session.mockResolvedValue({ tenantId: "tenant" });
  mocks.acquire.mockResolvedValue({ release: mocks.release });
  mocks.transaction.mockImplementation((fn) => fn(mocks.tx));
  mocks.tx.listing.findFirst.mockResolvedValue(listing());
  mocks.tx.publishAttempt.create.mockResolvedValue({ id: "new-attempt" });
});

describe("manual retry route", () => {
  it("refuses retry if the draft assets have already been purged", async () => {
    mocks.tx.wizardDraft.count.mockResolvedValue(0);
    expect((await post()).status).toBe(409);
    expect(mocks.tx.publishAttempt.create).not.toHaveBeenCalled();
    expect(mocks.tx.publishOutbox.create).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledOnce();
  });
  it("keeps the Printify stage succeeded and requests one republish on the existing listing", async () => {
    expect((await post()).status).toBe(200);
    const jobs = mocks.tx.publishJob.createMany.mock.calls[0][0].data;
    expect(jobs.find((job: { stage: string }) => job.stage === "PRINTIFY")).toMatchObject({
      listingId: "hoodie",
      status: "SUCCEEDED",
      progressData: { manualRepublish: { state: "requested" } },
    });
    expect(mocks.tx.listing.update).toHaveBeenCalledWith({
      where: { id: "hoodie" },
      data: { status: "PUBLISHING", activePublishAttemptId: "new-attempt" },
    });
    expect(mocks.tx.publishOutbox.create).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
  it("supersedes a delayed 30-minute waiting attempt and resets its waiting window", async () => {
    const old = listing({ status: "PUBLISHING", activePublishAttemptId: "old-attempt" });
    old.publishJobs[1] = {
      stage: "SHOPIFY",
      status: "WAITING_EXTERNAL",
      publishAttemptId: "old-attempt",
      progressData: {
        externalReconcile: { waitingSince: new Date(Date.now() - 31 * 60_000).toISOString() },
      },
    };
    mocks.tx.listing.findFirst.mockResolvedValue(old);
    await post();
    expect(mocks.tx.publishAttempt.update).toHaveBeenCalledWith({
      where: { id: "old-attempt" },
      data: expect.objectContaining({ status: "FAILED" }),
    });
    const jobs = mocks.tx.publishJob.createMany.mock.calls[0][0].data;
    expect(jobs[0].progressData.externalReconcile.completedChecks).toBe(0);
    expect(Date.parse(jobs[0].progressData.externalReconcile.waitingSince)).toBeGreaterThan(
      Date.now() - 5000,
    );
  });
  it("does not replace a recent waiting attempt or a double-clicked pending retry", async () => {
    for (const status of ["WAITING_EXTERNAL", "PENDING", "RUNNING"]) {
      const old = listing({ status: "PUBLISHING", activePublishAttemptId: "old-attempt" });
      old.publishJobs[1] = {
        stage: "SHOPIFY",
        status,
        publishAttemptId: "old-attempt",
        progressData: { externalReconcile: { waitingSince: new Date().toISOString() } },
      };
      mocks.tx.listing.findFirst.mockResolvedValue(old);
      expect(await (await post()).json()).toMatchObject({ status: "already_running" });
    }
    expect(mocks.tx.publishAttempt.create).not.toHaveBeenCalled();
  });
  it("returns busy without mutating rows when the old worker is currently running", async () => {
    mocks.acquire.mockRejectedValue(new MerchantAccountLockUnavailableError(new Date()));
    expect((await post()).status).toBe(409);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("does not request republish when a Shopify ID already exists", async () => {
    mocks.tx.listing.findFirst.mockResolvedValue(
      listing({ shopifyProductId: "gid://shopify/Product/1" }),
    );
    await post();
    const jobs = mocks.tx.publishJob.createMany.mock.calls[0][0].data;
    expect(jobs[1].progressData.manualRepublish).toBeUndefined();
  });
  it("does not request existing-product republish without a durable Printify ID", async () => {
    mocks.tx.listing.findFirst.mockResolvedValue(listing({ printifyProductId: null }));
    await post();
    const jobs = mocks.tx.publishJob.createMany.mock.calls[0][0].data;
    expect(jobs[1]).toMatchObject({ status: "PENDING" });
    expect(jobs[1].progressData).not.toHaveProperty("manualRepublish");
  });
  it("retains tenant isolation and releases the lease when not found", async () => {
    mocks.tx.listing.findFirst.mockResolvedValue(null);
    expect((await post()).status).toBe(404);
    expect(mocks.tx.listing.findFirst.mock.calls[0][0].where).toEqual({
      id: "hoodie",
      tenantId: "tenant",
    });
    expect(mocks.tx.publishAttempt.create).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledOnce();
  });
});
