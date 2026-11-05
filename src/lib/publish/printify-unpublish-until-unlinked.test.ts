import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isPrintifyProductLinked,
  unpublishPrintifyUntilUnlinked,
} from "./printify-unpublish-until-unlinked";

// Fake client whose product stays linked for the first `linkedReads` reads after unpublish.
function fakeClient(linkedReads: number) {
  let reads = 0;
  const calls = { unpublish: 0 };
  const client = {
    unpublishProduct: async () => {
      calls.unpublish += 1;
      return {};
    },
    getProduct: async () => {
      reads += 1;
      return reads <= linkedReads ? { external: { id: "shopify-1" } } : { external: undefined };
    },
  };
  return { client: client as never, calls };
}

const noSleep = async () => {};

describe("isPrintifyProductLinked", () => {
  it("treats an external object or a non-empty external array as linked", () => {
    assert.equal(isPrintifyProductLinked({ external: { id: "1" } }), true);
    assert.equal(isPrintifyProductLinked({ external: [{ id: "1" }] }), true);
    assert.equal(isPrintifyProductLinked({ external: [] }), false);
    assert.equal(isPrintifyProductLinked({ external: undefined }), false);
  });
});

describe("unpublishPrintifyUntilUnlinked", () => {
  it("stops after the first unpublish when Printify drops the link", async () => {
    const { client, calls } = fakeClient(0);
    const result = await unpublishPrintifyUntilUnlinked({
      client,
      shopId: 1,
      productId: "p",
      sleep: noSleep,
    });
    assert.deepEqual(result, { unlinked: true, attempts: 1 });
    assert.equal(calls.unpublish, 1);
  });

  it("unpublishes again when Printify re-links after the first 200", async () => {
    const { client, calls } = fakeClient(1);
    const result = await unpublishPrintifyUntilUnlinked({
      client,
      shopId: 1,
      productId: "p",
      sleep: noSleep,
    });
    assert.deepEqual(result, { unlinked: true, attempts: 2 });
    assert.equal(calls.unpublish, 2);
  });

  it("gives up after maxAttempts and reports the product as still linked", async () => {
    const { client, calls } = fakeClient(99);
    const result = await unpublishPrintifyUntilUnlinked({
      client,
      shopId: 1,
      productId: "p",
      maxAttempts: 3,
      sleep: noSleep,
    });
    assert.deepEqual(result, { unlinked: false, attempts: 3 });
    assert.equal(calls.unpublish, 3);
  });
});
