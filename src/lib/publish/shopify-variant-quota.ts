export const SHOPIFY_VARIANT_QUOTA_STORE_THRESHOLD = 50_000;
export const SHOPIFY_DAILY_VARIANT_BUDGET = 900;
export const SHOPIFY_VARIANT_QUOTA_WINDOW_MS = 24 * 60 * 60_000;
export const SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS = 10 * 60_000;
export const VARIANT_QUOTA_SCHEDULED_REASON = "SHOPIFY_VARIANT_QUOTA_SCHEDULED";

const MAX_SLOT_SEARCH = 60;
const RETRYABLE_LISTING_STATUSES = new Set(["FAILED", "PARTIAL_FAILURE"]);

export type VariantEvent = { at: Date; variants: number };
export type QuotaWindow = { start: number; end: number; variants: number };

export type VariantQuotaPlanInput = {
  now: Date;
  needed: number;
  creations: VariantEvent[];
  inFlightVariants: number;
  scheduled: VariantEvent[];
  budget?: number;
};

export type VariantQuotaDecision = "NOW" | "SCHEDULE" | "TOO_LARGE";

export type VariantQuotaPlan = {
  decision: VariantQuotaDecision;
  used: number;
  remaining: number;
  resetAt: Date | null;
  scheduledFor: Date | null;
};

export type VariantQuotaView = {
  applies: boolean;
  checkFailed: boolean;
  totalVariants: number | null;
  budget: number;
  needed: number;
  used: number;
  remaining: number;
  resetAt: string | null;
  decision: VariantQuotaDecision;
  scheduledFor: string | null;
};

export type PublishUnitCount = {
  unitType: "PAIR" | "DESIGN";
  unitId: string;
  selectedCount: number;
};

export type ListingForQuota = {
  status: string;
  wizardDraftDesignId: string | null;
  wizardDraftDesignPairId: string | null;
};

export function buildQuotaWindows(
  events: VariantEvent[],
  windowMs = SHOPIFY_VARIANT_QUOTA_WINDOW_MS,
): QuotaWindow[] {
  const sorted = events
    .filter((event) => Number.isFinite(event.at.getTime()) && event.variants > 0)
    .map((event) => ({ at: event.at.getTime(), variants: event.variants }))
    .sort((a, b) => a.at - b.at);
  const windows: QuotaWindow[] = [];

  for (const event of sorted) {
    const current = windows.at(-1);
    if (!current || event.at >= current.end) {
      windows.push({ start: event.at, end: event.at + windowMs, variants: event.variants });
    } else {
      current.variants += event.variants;
    }
  }

  return windows;
}

function windowAt(windows: QuotaWindow[], time: number): QuotaWindow | null {
  return windows.find((window) => time >= window.start && time < window.end) ?? null;
}

export function planVariantPublishSlot(input: VariantQuotaPlanInput): VariantQuotaPlan {
  const budget = input.budget ?? SHOPIFY_DAILY_VARIANT_BUDGET;
  const nowMs = input.now.getTime();
  const baseEvents: VariantEvent[] = [
    ...input.creations,
    ...input.scheduled,
    ...(input.inFlightVariants > 0
      ? [{ at: input.now, variants: input.inFlightVariants }]
      : []),
  ];
  const baseWindows = buildQuotaWindows(baseEvents);
  const currentWindow = windowAt(baseWindows, nowMs);
  const used = currentWindow?.variants ?? 0;
  const summary = {
    used,
    remaining: Math.max(0, budget - used),
    resetAt: currentWindow ? new Date(currentWindow.end) : null,
  };

  if (input.needed > budget) {
    return { decision: "TOO_LARGE", ...summary, scheduledFor: null };
  }

  const fits = (time: number) => {
    const windows = buildQuotaWindows([
      ...baseEvents,
      { at: new Date(time), variants: input.needed },
    ]);
    return (windowAt(windows, time)?.variants ?? 0) <= budget;
  };

  let candidate = nowMs;
  for (let attempt = 0; attempt < MAX_SLOT_SEARCH; attempt += 1) {
    if (fits(candidate)) {
      return candidate === nowMs
        ? { decision: "NOW", ...summary, scheduledFor: null }
        : { decision: "SCHEDULE", ...summary, scheduledFor: new Date(candidate) };
    }

    const blocking =
      windowAt(baseWindows, candidate) ?? baseWindows.find((window) => window.start > candidate);
    if (!blocking) break;
    candidate = blocking.end + SHOPIFY_VARIANT_QUOTA_RESET_BUFFER_MS;
  }

  throw new Error("Unable to find a Shopify variant quota slot");
}

export function countVariantsToPublish(
  units: PublishUnitCount[],
  listings: ListingForQuota[],
): number {
  return units.reduce((sum, unit) => {
    const listing = listings.find((candidate) =>
      unit.unitType === "PAIR"
        ? candidate.wizardDraftDesignPairId === unit.unitId
        : candidate.wizardDraftDesignId === unit.unitId && !candidate.wizardDraftDesignPairId,
    );
    if (!listing || RETRYABLE_LISTING_STATUSES.has(listing.status)) {
      return sum + Math.max(0, unit.selectedCount);
    }
    return sum;
  }, 0);
}

export function formatQuotaTime(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("hour")}:${part("minute")} ${part("day")}/${part("month")}`;
}
