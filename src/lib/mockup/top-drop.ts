export const DEFAULT_MOCKUP_FRAME_TOP_DROP_RATIO = 0.03;
export const THE_LUCKY_LOUNGE_MOCKUP_FRAME_TOP_DROP_RATIO = 0.02;

/**
 * Vertical top-drop ratio (fraction of mockup height) applied to custom mockup frames.
 * - The Lucky Lounge: +2% (`0.02`) — 1% higher than the default.
 * - All other stores: +3% (`0.03`) below the configured top edge so artwork never hugs the collar.
 */
export function getMockupFrameTopDropRatio(
  store?: {
    name?: string | null;
    shopifyDomain?: string | null;
  } | null,
): number {
  const haystack = `${store?.name ?? ""} ${store?.shopifyDomain ?? ""}`
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  if (haystack.includes("theluckylounge") || haystack.includes("luckylounge")) {
    return THE_LUCKY_LOUNGE_MOCKUP_FRAME_TOP_DROP_RATIO;
  }
  return DEFAULT_MOCKUP_FRAME_TOP_DROP_RATIO;
}
