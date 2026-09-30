import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { promoteWaitingExternalReconcileForStore } from "./shopify-product-webhook";

function fakeDeps(jobState: string) {
  const promoted: string[] = [];
  const throttled = new Set<string>();

  return {
    promoted,
    deps: {
      findWaitingJobs: async () => [
        {
          publishAttemptId: "att-1",
          nextRetryAt: new Date("2026-09-30T10:00:00Z"),
          listing: {
            id: "lst-1",
            tenantId: "t-1",
            wizardDraftId: "d-1",
            activePublishAttemptId: "att-1",
          },
        },
        {
          publishAttemptId: "att-stale",
          nextRetryAt: new Date("2026-09-30T10:00:00Z"),
          listing: {
            id: "lst-2",
            tenantId: "t-1",
            wizardDraftId: "d-1",
            activePublishAttemptId: "att-new",
          },
        },
      ],
      getJob: async (jobId: string) => ({
        getState: async () => jobState,
        promote: async () => {
          promoted.push(jobId);
        },
      }),
      acquireThrottle: async (key: string) => {
        if (throttled.has(key)) return false;
        throttled.add(key);
        return true;
      },
    },
  };
}

describe("promoteWaitingExternalReconcileForStore", () => {
  it("promotes the delayed reconcile job of active attempts only", async () => {
    const { deps, promoted } = fakeDeps("delayed");
    const count = await promoteWaitingExternalReconcileForStore("store-1", deps);

    assert.equal(count, 1);
    assert.deepEqual(promoted, [
      `publish-lst-1-att-1-shopify-external-${new Date("2026-09-30T10:00:00Z").getTime()}`,
    ]);
  });

  it("does not promote jobs that are not delayed", async () => {
    const { deps, promoted } = fakeDeps("active");

    assert.equal(await promoteWaitingExternalReconcileForStore("store-1", deps), 0);
    assert.deepEqual(promoted, []);
  });

  it("throttles repeated webhooks for the same attempt", async () => {
    const { deps, promoted } = fakeDeps("delayed");

    await promoteWaitingExternalReconcileForStore("store-1", deps);
    await promoteWaitingExternalReconcileForStore("store-1", deps);

    assert.equal(promoted.length, 1);
  });
});
