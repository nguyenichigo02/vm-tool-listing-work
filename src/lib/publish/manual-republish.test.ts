import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { republishExistingPrintify } from "./manual-republish";
import { needsShopifySyncAttention, requestedManualRepublish } from "./manual-republish-policy";

function fixture() {
  const events: string[] = [];
  const audits: Record<string, unknown>[] = [];
  return {
    events,
    audits,
    input: {
      productId: "existing-hoodie",
      isLocked: async () => false,
      discoverShopify: async () => {
        events.push("discover");
        return false;
      },
      persist: async (audit: Record<string, unknown>) => {
        events.push(String(audit.state));
        audits.push(audit);
      },
      publish: async () => {
        events.push("publish-existing-hoodie");
        return {};
      },
    },
  };
}

describe("manual publish of the existing Printify product", () => {
  it("discovers Shopify and persists sending before exactly one publish", async () => {
    const { input, events, audits } = fixture();
    await republishExistingPrintify(input);
    assert.deepEqual(events, ["discover", "sending", "publish-existing-hoodie", "accepted"]);
    assert.equal(audits[1].productId, "existing-hoodie");
    assert.equal(requestedManualRepublish({ manualRepublish: audits[1] }), false);
  });
  it("does not publish when Shopify has a full or partial candidate", async () => {
    const { input, events } = fixture();
    input.discoverShopify = async () => true;
    await republishExistingPrintify(input);
    assert.deepEqual(events, ["skipped_existing"]);
  });
  it("rechecks the Printify lock after Shopify discovery and skips a locked product", async () => {
    const { input, events } = fixture();
    input.isLocked = async () => {
      events.push("read-current-lock");
      return true;
    };
    await republishExistingPrintify(input);
    assert.deepEqual(events, ["discover", "read-current-lock", "skipped_locked"]);
  });
  it("never interprets a Shopify API failure as absence", async () => {
    const { input, events } = fixture();
    input.discoverShopify = async () => {
      throw new Error("Shopify unavailable");
    };
    await assert.rejects(republishExistingPrintify(input), /Shopify unavailable/);
    assert.deepEqual(events, []);
  });
  it("does not send when the durable marker cannot be saved", async () => {
    const { input, events } = fixture();
    input.persist = async () => {
      throw new Error("database unavailable");
    };
    await assert.rejects(republishExistingPrintify(input), /database unavailable/);
    assert.deepEqual(events, ["discover"]);
  });
  it("records an uncertain POST and stops without automatically repeating it", async () => {
    const { input, events, audits } = fixture();
    input.publish = async () => {
      events.push("publish");
      throw new Error("connection reset");
    };
    await assert.rejects(republishExistingPrintify(input), { name: "AmbiguousExternalWriteError" });
    assert.deepEqual(events, ["discover", "sending", "publish", "uncertain"]);
    assert.equal(requestedManualRepublish({ manualRepublish: audits[1] }), false);
  });
  it("refuses a missing product ID", async () => {
    const { input, events } = fixture();
    input.productId = "";
    await assert.rejects(republishExistingPrintify(input), /product ID is required/);
    assert.deepEqual(events, []);
  });
  it("only a fresh explicit request permits sending; crash recovery does not", () => {
    assert.equal(requestedManualRepublish({ manualRepublish: { state: "requested" } }), true);
    for (const state of [
      "sending",
      "accepted",
      "uncertain",
      "skipped_existing",
      "skipped_locked",
    ]) {
      assert.equal(requestedManualRepublish({ manualRepublish: { state } }), false);
    }
    assert.equal(requestedManualRepublish(null), false);
  });
});

describe("long Shopify waiting state", () => {
  it("becomes actionable after 30 minutes while remaining WAITING_EXTERNAL", () => {
    const now = Date.parse("2026-10-12T02:00:00Z");
    const job = {
      stage: "SHOPIFY",
      status: "WAITING_EXTERNAL",
      progressData: { externalReconcile: { waitingSince: "2026-10-12T01:30:00Z" } },
    };
    assert.equal(needsShopifySyncAttention(job, now - 1), false);
    assert.equal(needsShopifySyncAttention(job, now), true);
    assert.equal(needsShopifySyncAttention({ ...job, status: "RUNNING" }, now), false);
    assert.equal(needsShopifySyncAttention({ ...job, progressData: null }, now), false);
  });
});
