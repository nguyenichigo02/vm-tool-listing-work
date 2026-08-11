import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acquireCatalogRefreshLease,
  catalogBudgetKey,
  catalogRefreshLockKey,
  reserveCatalogBudget,
  type CatalogRedis,
} from "./catalog-coordination";

class FakeCatalogRedis implements CatalogRedis {
  budgetReservations = 0;
  keys = new Map<string, string>();

  async set(key: string, value: string, ...args: Array<string | number>) {
    if (args.includes("NX") && this.keys.has(key)) return null;
    this.keys.set(key, value);
    return "OK";
  }

  async get(key: string) {
    return this.keys.get(key) ?? null;
  }

  async pttl() {
    return 0;
  }

  async eval(script: string) {
    if (script.includes("ZREMRANGEBYSCORE")) {
      this.budgetReservations += 1;
      return this.budgetReservations <= 80
        ? [1, 0]
        : [0, 61_000];
    }
    for (const [key, value] of this.keys) {
      if (value === "lease-token") this.keys.delete(key);
    }
    return 1;
  }

  disconnect() {}
}

test("rolling budget rejects request 81 inside sixty seconds", async () => {
  const redis = new FakeCatalogRedis();
  for (let index = 0; index < 80; index += 1) {
    const result = await reserveCatalogBudget({ accountId: "a", nowMs: 1_000 + index, redis });
    assert.equal(result.allowed, true);
  }
  const denied = await reserveCatalogBudget({ accountId: "a", nowMs: 20_000, redis });
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAt);
  assert.equal(catalogBudgetKey("a"), "printify:catalog-budget:a");
});

test("lease uses the blueprint/provider key and is owner-safe", async () => {
  const redis = new FakeCatalogRedis();
  const first = await acquireCatalogRefreshLease({ blueprintId: 706, printProviderId: 99, redis });
  assert.ok(first);
  assert.equal(catalogRefreshLockKey(706, 99), "printify:catalog-refresh-lock:706:99:oos");
  assert.equal(
    await acquireCatalogRefreshLease({ blueprintId: 706, printProviderId: 99, redis }),
    null,
  );
  await first.release();
});
