import assert from "node:assert/strict";
import { test } from "node:test";
import { orderCatalogAccounts } from "./catalog-account-pool";

test("preferred active account is first, then least recently used", () => {
  const result = orderCatalogAccounts(
    [
      { id: "alternate", lastUsedAt: 100 },
      { id: "preferred", lastUsedAt: 200 },
      { id: "unused", lastUsedAt: null },
    ],
    "preferred",
  );
  assert.deepEqual(result.map((item) => item.id), ["preferred", "unused", "alternate"]);
});

test("ties are deterministic by account ID", () => {
  const result = orderCatalogAccounts(
    [
      { id: "b", lastUsedAt: null },
      { id: "a", lastUsedAt: null },
    ],
    null,
  );
  assert.deepEqual(result.map((item) => item.id), ["a", "b"]);
});
