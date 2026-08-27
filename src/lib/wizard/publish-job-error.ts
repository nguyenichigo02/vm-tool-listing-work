export interface PersistedPublishJobErrorSource {
  progressData?: unknown;
  lastError?: string | null;
}

function readTechnicalError(progressData: unknown): string | null {
  if (!progressData || typeof progressData !== "object" || Array.isArray(progressData)) {
    return null;
  }

  const technicalError = (progressData as Record<string, unknown>).technicalError;
  return typeof technicalError === "string" && technicalError.trim() ? technicalError.trim() : null;
}

export function publishJobErrorMessage(
  job: PersistedPublishJobErrorSource,
  fallback: string,
): string {
  const lastError = job.lastError?.trim();
  return readTechnicalError(job.progressData) ?? (lastError || fallback);
}
