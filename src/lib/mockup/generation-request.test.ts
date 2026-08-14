import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMockupGenerationKey,
  buildMockupGenerationScopeKey,
  createOrReuseGenerationJob,
} from "./generation-request";
import {
  buildMockupGenerationRequest,
  createGenerationSingleFlight,
} from "./generation-single-flight";

test("buildMockupGenerationKey is stable for equivalent unordered configuration", () => {
  const first = buildMockupGenerationKey({
    templateId: "template-1",
    enabledColorIds: ["black", "white"],
    sizesByColor: { white: ["XL", "M"], black: ["L", "S"] },
    placement: { front: { y: 0.2, x: 0.5 } },
  });
  const second = buildMockupGenerationKey({
    placement: { front: { x: 0.5, y: 0.2 } },
    sizesByColor: { black: ["S", "L"], white: ["M", "XL"] },
    enabledColorIds: ["white", "black"],
    templateId: "template-1",
  });

  assert.equal(first, second);
});

test("manual regeneration uses its request id while auto generation reuses its key", () => {
  const baseKey = "configuration-hash";

  assert.equal(
    buildMockupGenerationScopeKey(baseKey, { mode: "auto" }),
    buildMockupGenerationScopeKey(baseKey, { mode: "auto" }),
  );
  assert.equal(
    buildMockupGenerationScopeKey(baseKey, { mode: "manual", requestId: "click-1" }),
    buildMockupGenerationScopeKey(baseKey, { mode: "manual", requestId: "click-1" }),
  );
  assert.notEqual(
    buildMockupGenerationScopeKey(baseKey, { mode: "manual", requestId: "click-1" }),
    buildMockupGenerationScopeKey(baseKey, { mode: "manual", requestId: "click-2" }),
  );
});

test("generation single-flight rejects re-entry until the current request settles", async () => {
  const singleFlight = createGenerationSingleFlight();
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let executions = 0;

  const first = singleFlight.run(async () => {
    executions += 1;
    await firstBlocked;
    return "first";
  });
  const duplicate = await singleFlight.run(async () => {
    executions += 1;
    return "duplicate";
  });

  assert.equal(duplicate, undefined);
  assert.equal(executions, 1);

  releaseFirst();
  assert.equal(await first, "first");
  assert.equal(
    await singleFlight.run(async () => {
      executions += 1;
      return "next";
    }),
    "next",
  );
  assert.equal(executions, 2);
});

test("manual request payload gets a fresh id while auto payload stays reusable", () => {
  let requestIds = 0;
  const createRequestId = () => `request-${++requestIds}`;

  assert.deepEqual(buildMockupGenerationRequest("draft-1", "auto", createRequestId), {
    draftId: "draft-1",
    mode: "auto",
  });
  assert.deepEqual(buildMockupGenerationRequest("draft-1", "manual", createRequestId), {
    draftId: "draft-1",
    mode: "manual",
    requestId: "request-1",
  });
  assert.deepEqual(buildMockupGenerationRequest("draft-1", "manual", createRequestId), {
    draftId: "draft-1",
    mode: "manual",
    requestId: "request-2",
  });
});

test("concurrent generation claims converge on the one uniquely stored job", async () => {
  type Job = { id: string; generationKey: string };
  const jobs = new Map<string, Job>();
  let createCalls = 0;

  const claim = () =>
    createOrReuseGenerationJob({
      generationKey: "auto:config:design-1",
      findExisting: async (generationKey) => jobs.get(generationKey) ?? null,
      create: async () => {
        createCalls += 1;
        await Promise.resolve();
        if (jobs.has("auto:config:design-1")) {
          throw Object.assign(new Error("unique constraint"), { code: "P2002" });
        }
        const job = { id: "job-1", generationKey: "auto:config:design-1" };
        jobs.set(job.generationKey, job);
        return job;
      },
    });

  const [first, second] = await Promise.all([claim(), claim()]);

  assert.deepEqual(first.job, { id: "job-1", generationKey: "auto:config:design-1" });
  assert.deepEqual(second.job, first.job);
  assert.equal(jobs.size, 1);
  assert.equal(createCalls, 2);
  assert.equal([first.reused, second.reused].filter(Boolean).length, 1);
});
