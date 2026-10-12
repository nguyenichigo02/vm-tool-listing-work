export const SHOPIFY_SYNC_ATTENTION_AFTER_MS = 30 * 60_000;

type Progress = Record<string, unknown>;
export function progressObject(value: unknown): Progress {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Progress) : {};
}

export function needsShopifySyncAttention(
  job: {
    stage: string;
    status: string;
    progressData?: unknown;
  },
  now = Date.now(),
): boolean {
  if (job.stage !== "SHOPIFY" || job.status !== "WAITING_EXTERNAL") return false;
  const waitingSince = progressObject(
    progressObject(job.progressData).externalReconcile,
  ).waitingSince;
  return (
    typeof waitingSince === "string" &&
    now - Date.parse(waitingSince) >= SHOPIFY_SYNC_ATTENTION_AFTER_MS
  );
}

export function requestedManualRepublish(progressData: unknown): boolean {
  return progressObject(progressObject(progressData).manualRepublish).state === "requested";
}
