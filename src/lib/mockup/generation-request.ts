import { createHash } from "node:crypto";

type GenerationScope = { mode: "auto" } | { mode: "manual"; requestId: string };

type CreateOrReuseGenerationJobInput<T> = {
  generationKey: string;
  findExisting: (generationKey: string) => Promise<T | null>;
  create: () => Promise<T>;
};

export function buildMockupGenerationKey(configuration: unknown): string {
  const canonical = JSON.stringify(canonicalize(configuration));
  return createHash("sha256").update(canonical).digest("hex");
}

export function buildMockupGenerationScopeKey(baseKey: string, scope: GenerationScope): string {
  if (scope.mode === "auto") return `auto:${baseKey}`;

  const requestId = scope.requestId.trim();
  if (!requestId) throw new Error("Manual mockup generation requires a request id");
  return `manual:${requestId}:${baseKey}`;
}

export function buildMockupJobGenerationKey(
  scopeKey: string,
  draftDesignId: string | null,
  designId: string,
): string {
  return `${scopeKey}:${draftDesignId ?? designId}`;
}

export async function createOrReuseGenerationJob<T>(
  input: CreateOrReuseGenerationJobInput<T>,
): Promise<{ job: T; reused: boolean }> {
  const existing = await input.findExisting(input.generationKey);
  if (existing) return { job: existing, reused: true };

  try {
    return { job: await input.create(), reused: false };
  } catch (error) {
    if (!isPrismaUniqueConstraintError(error)) throw error;
    const racedJob = await input.findExisting(input.generationKey);
    if (!racedJob) throw error;
    return { job: racedJob, reused: true };
  }
}

function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value
      .map(canonicalize)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

function isPrismaUniqueConstraintError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}
