export function formatRelativeTime(value: string | Date, now = new Date()): string {
  const timestamp = typeof value === "string" ? Date.parse(value) : value.getTime();
  if (!Number.isFinite(timestamp)) return "";

  const elapsedMinutes = Math.max(0, Math.floor((now.getTime() - timestamp) / 60_000));
  if (elapsedMinutes < 1) return "just now";
  if (elapsedMinutes < 60) return `${elapsedMinutes} minute${elapsedMinutes === 1 ? "" : "s"} ago`;

  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours} hour${elapsedHours === 1 ? "" : "s"} ago`;

  const elapsedDays = Math.floor(elapsedHours / 24);
  if (elapsedDays < 7) return `${elapsedDays} day${elapsedDays === 1 ? "" : "s"} ago`;

  const elapsedWeeks = Math.floor(elapsedDays / 7);
  if (elapsedDays < 30) return `${elapsedWeeks} week${elapsedWeeks === 1 ? "" : "s"} ago`;

  const elapsedMonths = Math.floor(elapsedDays / 30);
  if (elapsedDays < 365) return `${elapsedMonths} month${elapsedMonths === 1 ? "" : "s"} ago`;

  const elapsedYears = Math.floor(elapsedDays / 365);
  return `${elapsedYears} year${elapsedYears === 1 ? "" : "s"} ago`;
}
