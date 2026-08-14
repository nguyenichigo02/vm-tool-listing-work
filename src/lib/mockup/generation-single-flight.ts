export type GenerationSingleFlight = {
  run<T>(task: () => Promise<T>): Promise<T | undefined>;
};

export type MockupGenerationMode = "auto" | "manual";

export function buildMockupGenerationRequest(
  draftId: string,
  mode: MockupGenerationMode,
  createRequestId: () => string = () => globalThis.crypto.randomUUID(),
): { draftId: string; mode: MockupGenerationMode; requestId?: string } {
  return mode === "manual" ? { draftId, mode, requestId: createRequestId() } : { draftId, mode };
}

export function createGenerationSingleFlight(): GenerationSingleFlight {
  let inFlight = false;

  return {
    async run<T>(task: () => Promise<T>): Promise<T | undefined> {
      if (inFlight) return undefined;
      inFlight = true;
      try {
        return await task();
      } finally {
        inFlight = false;
      }
    },
  };
}
