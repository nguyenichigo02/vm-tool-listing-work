import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { deleteDraftWithPrintifyCleanup } from "./cleanup";

describe("deleteDraftWithPrintifyCleanup", () => {
  it("deletes remote Printify draft product before deleting the local draft", async () => {
    const calls: string[] = [];
    const deleteProduct = mock.fn(async () => {
      calls.push("remote");
    });
    const db = {
      wizardDraft: {
        findFirst: mock.fn(async () => ({
          id: "draft-1",
          storeId: "store-1",
          printifyDraftProductId: "product-1",
        })),
        delete: mock.fn(async () => {
          calls.push("local");
          return { id: "draft-1" };
        }),
      },
    };

    await deleteDraftWithPrintifyCleanup("draft-1", "tenant-1", {
      db: db as any,
      getClientForStore: mock.fn(async () => ({
        client: { deleteProduct },
        externalShopId: 123,
      })) as any,
    });

    assert.deepEqual(calls, ["remote", "local"]);
    const deleteProductArgs = deleteProduct.mock.calls[0].arguments as unknown[];
    assert.equal(deleteProductArgs[0], 123);
    assert.equal(deleteProductArgs[1], "product-1");
  });

  it("still deletes local draft when Printify cleanup fails", async () => {
    const logger = { warn: mock.fn() };
    const db = {
      wizardDraft: {
        findFirst: mock.fn(async () => ({
          id: "draft-1",
          storeId: "store-1",
          printifyDraftProductId: "product-1",
        })),
        delete: mock.fn(async () => ({ id: "draft-1" })),
      },
    };

    await deleteDraftWithPrintifyCleanup("draft-1", "tenant-1", {
      db: db as any,
      getClientForStore: mock.fn(async () => {
        throw new Error("Printify unavailable");
      }) as any,
      logger,
    });

    assert.equal(db.wizardDraft.delete.mock.calls.length, 1);
    assert.equal(logger.warn.mock.calls.length, 1);
  });

  it("archives a successful wizard without deleting its tracking history", async () => {
    const calls: string[] = [];
    const updateCalls: unknown[] = [];
    const db = {
      wizardDraft: {
        findFirst: mock.fn(async () => ({
          id: "draft-1",
          status: "PUBLISHED",
          storeId: "store-1",
          printifyDraftProductId: "product-1",
          listings: [
            {
              status: "ACTIVE",
              activePublishAttemptId: null,
              publishJobs: [],
            },
          ],
        })),
        update: mock.fn(async (input: unknown) => {
          calls.push("archive");
          updateCalls.push(input);
          return { id: "draft-1", status: "ABANDONED" };
        }),
        delete: mock.fn(async () => {
          calls.push("delete");
          return { id: "draft-1" };
        }),
      },
    };

    await deleteDraftWithPrintifyCleanup("draft-1", "tenant-1", {
      db: db as any,
      getClientForStore: mock.fn(async () => {
        throw new Error("must not delete the remote product when archiving");
      }) as any,
    });

    assert.deepEqual(calls, ["archive"]);
    assert.deepEqual(updateCalls, [
      {
        where: { id: "draft-1" },
        data: { status: "ABANDONED" },
      },
    ]);
  });

  it("does not delete a wizard while its publish is still running", async () => {
    const db = {
      wizardDraft: {
        findFirst: mock.fn(async () => ({
          id: "draft-1",
          status: "PUBLISHED",
          storeId: null,
          printifyDraftProductId: null,
          listings: [
            {
              status: "PUBLISHING",
              activePublishAttemptId: "attempt-1",
              publishJobs: [{ status: "RUNNING" }],
            },
          ],
        })),
        update: mock.fn(),
        delete: mock.fn(),
      },
    };

    await assert.rejects(
      deleteDraftWithPrintifyCleanup("draft-1", "tenant-1", { db: db as any }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("Wizard đang publish") &&
        (error as { code?: string }).code === "WIZARD_LOCKED",
    );
    assert.equal(db.wizardDraft.update.mock.calls.length, 0);
    assert.equal(db.wizardDraft.delete.mock.calls.length, 0);
  });
});
