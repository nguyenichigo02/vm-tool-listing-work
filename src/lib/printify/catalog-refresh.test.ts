import assert from "node:assert/strict";
import { test } from "node:test";
import { type CatalogRefreshDependencies, refreshCatalogSnapshot } from "./catalog-refresh";
import {
  type CatalogRefreshPayload,
  type CatalogSnapshotVariant,
  CatalogUnavailableError,
} from "./catalog-types";
import { PrintifyRateLimitError, PrintifyServerError } from "./client";

const payload: CatalogRefreshPayload = {
  tenantId: "tenant-1",
  blueprintId: 706,
  printProviderId: 99,
  includeOutOfStock: true,
  preferredAccountId: "preferred",
};

function rateLimitError(retryAfterMs: number) {
  return new PrintifyRateLimitError("rate limited", {
    status: 429,
    endpoint: "/catalog/blueprints/706/print_providers/99/variants.json",
    method: "GET",
    responseBody: "{}",
    retryAfterMs,
    requestId: "request-1",
  });
}

function serverError() {
  return new PrintifyServerError("Printify server error (500).", {
    status: 500,
    endpoint: "/catalog/blueprints/706/print_providers/99/variants.json",
    method: "GET",
    responseBody: '{"request_id":"request-500"}',
    retryAfterMs: null,
    requestId: "request-500",
  });
}

function dependencies(input: {
  accounts: string[];
  fetch: (accountId: string) => Promise<{ variants: CatalogSnapshotVariant[] }>;
  calls: string[];
}): CatalogRefreshDependencies {
  return {
    acquireLease: async () => ({ key: "lock", token: "token", release: async () => undefined }),
    listAccounts: async () => input.accounts,
    createClient: async ({ accountId }) => ({
      client: { getBlueprintVariants: async () => input.fetch(accountId) },
      merchantAccountId: accountId,
      close: () => undefined,
    }),
    reserveBudget: async () => ({ allowed: true, retryAt: null }),
    markAccountUsed: async () => undefined,
    readSnapshot: async () => null,
    replaceSnapshot: async ({ variants, sourceAccountId }) => ({
      variants,
      sourceAccountId,
      fetchedAt: new Date("2026-08-11T08:00:00.000Z"),
      snapshotHash: "hash",
    }),
  } as CatalogRefreshDependencies;
}

test("429 tries one alternate and persists the alternate snapshot", async () => {
  const calls: string[] = [];
  const result = await refreshCatalogSnapshot(
    payload,
    dependencies({
      accounts: ["preferred", "alternate", "third"],
      calls,
      fetch: async (accountId) => {
        calls.push(accountId);
        if (accountId === "preferred") throw rateLimitError(120_000);
        return { variants: [] };
      },
    }),
  );
  assert.deepEqual(calls, ["preferred", "alternate"]);
  assert.equal(result.freshness, "fresh");
});

test("never makes a third external attempt", async () => {
  const calls: string[] = [];
  await assert.rejects(
    () =>
      refreshCatalogSnapshot(
        payload,
        dependencies({
          accounts: ["preferred", "alternate", "third"],
          calls,
          fetch: async (accountId) => {
            calls.push(accountId);
            throw rateLimitError(120_000);
          },
        }),
      ),
    CatalogUnavailableError,
  );
  assert.deepEqual(calls, ["preferred", "alternate"]);
});

test("500 tries one alternate and persists the alternate snapshot", async () => {
  const calls: string[] = [];
  const result = await refreshCatalogSnapshot(
    payload,
    dependencies({
      accounts: ["preferred", "alternate", "third"],
      calls,
      fetch: async (accountId) => {
        calls.push(accountId);
        if (accountId === "preferred") throw serverError();
        return { variants: [] };
      },
    }),
  );

  assert.deepEqual(calls, ["preferred", "alternate"]);
  assert.equal(result.freshness, "fresh");
});

test("500 never makes a third external attempt", async () => {
  const calls: string[] = [];
  await assert.rejects(
    () =>
      refreshCatalogSnapshot(
        payload,
        dependencies({
          accounts: ["preferred", "alternate", "third"],
          calls,
          fetch: async (accountId) => {
            calls.push(accountId);
            throw serverError();
          },
        }),
      ),
    CatalogUnavailableError,
  );
  assert.deepEqual(calls, ["preferred", "alternate"]);
});
