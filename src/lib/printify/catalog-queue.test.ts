import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogRefreshJobId } from "./catalog-queue";

test("catalog refresh jobs are deduplicated by blueprint/provider snapshot", () => {
  assert.equal(
    catalogRefreshJobId({
      tenantId: "tenant-1",
      blueprintId: 706,
      printProviderId: 99,
      includeOutOfStock: true,
      preferredAccountId: "account-1",
    }),
    "printify-catalog-706-99-oos",
  );
});
