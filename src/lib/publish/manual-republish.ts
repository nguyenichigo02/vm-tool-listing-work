import { AmbiguousExternalWriteError } from "./errors";
import { progressObject } from "./manual-republish-policy";

/** Each user retry permits at most one write. Persist before POST so crashes only resume reads. */
export async function republishExistingPrintify(input: {
  productId: string;
  isLocked: () => Promise<boolean>;
  discoverShopify: () => Promise<boolean>;
  persist: (audit: Record<string, unknown>) => Promise<void>;
  publish: () => Promise<unknown>;
}): Promise<void> {
  if (!input.productId.trim()) throw new Error("Existing Printify product ID is required");
  // A candidate with only some variants is enough to prohibit another publish.
  if (await input.discoverShopify()) {
    await input.persist({ state: "skipped_existing", checkedAt: new Date().toISOString() });
    return;
  }
  if (await input.isLocked()) {
    await input.persist({ state: "skipped_locked", checkedAt: new Date().toISOString() });
    return;
  }
  const sentAt = new Date().toISOString();
  const requestStartedAt = Date.now();
  await input.persist({ state: "sending", productId: input.productId, sentAt });
  let response: unknown;
  try {
    response = await input.publish();
  } catch (error) {
    const metadata = progressObject(error);
    await input.persist({
      state: "uncertain",
      productId: input.productId,
      sentAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - requestStartedAt,
      error: error instanceof Error ? error.message.slice(0, 2000) : "Unknown publish error",
      status: typeof metadata.status === "number" ? metadata.status : null,
      requestId: typeof metadata.requestId === "string" ? metadata.requestId : null,
    });
    throw new AmbiguousExternalWriteError({
      stage: "PRINTIFY",
      reasonCode: "PRINTIFY_AMBIGUOUS_WRITE",
      operation: "republish-existing",
    });
  }
  await input.persist({
    state: "accepted",
    productId: input.productId,
    sentAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - requestStartedAt,
    response: JSON.stringify(response ?? null).slice(0, 2000),
  });
}
