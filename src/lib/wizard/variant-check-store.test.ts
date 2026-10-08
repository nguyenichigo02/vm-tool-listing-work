import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWizardStore } from "./use-wizard-store";
import { getWizardVariantSelectionKey } from "./variant-readiness";
import { checklistFor, selection } from "./variant-readiness.test-fixtures";

const initial = useWizardStore.getState();
const response = (data: unknown, ok = true) => ({ ok, json: async () => data });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const draft = () => ({
  ...selection,
  designId: null,
  blueprintId: 12,
  printProviderId: 99,
  productType: "T-shirt",
  selectedColors: null,
  placementOverride: null,
  placement: null,
  aiContent: null,
  currentStep: 3,
  status: "DRAFT",
  mockupJobs: [],
  draftDesigns: selection.draftDesigns.map((d, sortOrder) => ({ ...d, designId: d.id, sortOrder })),
  designPairs: selection.designPairs.map((p, sortOrder) => ({ ...p, draftId: "draft", sortOrder })),
});
const currentChecklist = () => ({
  ...checklistFor(),
  variantSelectionKey: getWizardVariantSelectionKey(useWizardStore.getState().draft),
});

beforeEach(() =>
  useWizardStore.setState({ ...initial, draft: draft(), checklist: currentChecklist() }),
);
afterEach(() => {
  const timer = useWizardStore.getState().saveTimer;
  if (timer) clearTimeout(timer);
  vi.unstubAllGlobals();
});

describe("saving and checking the current Step 3 selection", () => {
  it("persists changed sizes before checking and refreshes only checklist", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(response({ enabledSizesByColor: { Black: ["S"], White: ["S"] } }))
      .mockImplementationOnce(async () =>
        response({ checklist: currentChecklist(), aiContent: "must not overwrite local content" }),
      );
    vi.stubGlobal("fetch", fetch);
    await useWizardStore
      .getState()
      .updateDraft({ enabledSizesByColor: { Black: ["S"], White: ["S"] } }, { debounce: false });
    expect(await useWizardStore.getState().checkDraftVariants()).toBe(true);
    expect(fetch.mock.calls[0][1].method).toBe("PATCH");
    expect(useWizardStore.getState().draft?.aiContent).toBeNull();
    expect(useWizardStore.getState().pendingPatch).toEqual({});
  });
  it("keeps failed edits retryable and never checks old persisted sizes", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error("network unavailable"));
    vi.stubGlobal("fetch", fetch);
    await useWizardStore.getState().updateDraft({ enabledSizes: ["S"] }, { debounce: false });
    expect(await useWizardStore.getState().checkDraftVariants()).toBe(false);
    expect(useWizardStore.getState().pendingPatch).toEqual({ enabledSizes: ["S"] });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch
      .mockResolvedValueOnce(response({ enabledSizes: ["S"] }))
      .mockImplementationOnce(async () => response({ checklist: currentChecklist() }));
    expect(await useWizardStore.getState().checkDraftVariants()).toBe(true);
  });
  it("rejects a response if sizes change during the check", async () => {
    const pending = deferred<ReturnType<typeof response>>();
    const oldChecklist = currentChecklist();
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(pending.promise));
    const checking = useWizardStore.getState().checkDraftVariants();
    await Promise.resolve();
    await Promise.resolve();
    await useWizardStore.getState().updateDraft({ enabledSizes: ["XS"] }, { debounce: false });
    pending.resolve(response({ checklist: oldChecklist }));
    expect(await checking).toBe(false);
    expect(useWizardStore.getState().draft?.enabledSizes).toEqual(["XS"]);
  });
  it("drains newer edits made during an in-flight save", async () => {
    const first = deferred<ReturnType<typeof response>>();
    const fetch = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(response({ enabledSizes: ["XS"] }));
    vi.stubGlobal("fetch", fetch);
    await useWizardStore.getState().updateDraft({ enabledSizes: ["S"] }, { debounce: false });
    const saving = useWizardStore.getState().saveDraftImmediately();
    await useWizardStore.getState().updateDraft({ enabledSizes: ["XS"] }, { debounce: false });
    first.resolve(response({ enabledSizes: ["S"] }));
    await saving;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(useWizardStore.getState().draft?.enabledSizes).toEqual(["XS"]);
    expect(useWizardStore.getState().pendingPatch).toEqual({});
  });
  it("does not apply a checklist from another draft", async () => {
    const pending = deferred<ReturnType<typeof response>>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(pending.promise));
    const checking = useWizardStore.getState().checkDraftVariants();
    await Promise.resolve();
    await Promise.resolve();
    const otherDraft = { ...draft(), id: "other" };
    useWizardStore.setState({ draft: otherDraft, checklist: null });
    pending.resolve(response({ checklist: checklistFor() }));
    expect(await checking).toBe(false);
    expect(useWizardStore.getState().checklist).toBeNull();
  });
});
