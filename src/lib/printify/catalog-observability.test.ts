import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCatalogEvent } from "./catalog-observability";

test("catalog events contain diagnostic IDs but never credentials or product content", () => {
  const event = buildCatalogEvent(
    {
      type: "refresh.failover",
      blueprintId: 706,
      printProviderId: 99,
      accountId: "account-1",
      retryAfterMs: 120_000,
    },
    new Date("2026-08-11T08:00:00.000Z"),
  );

  assert.equal(event.type, "refresh.failover");
  assert.equal(event.accountId, "account-1");
  assert.equal("apiKey" in event, false);
  assert.equal("title" in event, false);
  assert.equal(event.occurredAt, "2026-08-11T08:00:00.000Z");
});
