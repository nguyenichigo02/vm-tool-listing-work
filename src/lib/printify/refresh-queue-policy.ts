export const PRINTIFY_REFRESH_REQUEUE_SUPPRESSION_MS = 5 * 60_000;
export const PRINTIFY_REFRESH_JOB_RETENTION_SECONDS =
  PRINTIFY_REFRESH_REQUEUE_SUPPRESSION_MS / 1_000;

export function shouldRequeueTerminalRefreshJob(
  state: string,
  finishedOn: number | undefined,
  nowMs = Date.now(),
): boolean {
  if (state !== "failed" && state !== "completed") return false;
  if (finishedOn === undefined) return false;

  return nowMs - finishedOn >= PRINTIFY_REFRESH_REQUEUE_SUPPRESSION_MS;
}
