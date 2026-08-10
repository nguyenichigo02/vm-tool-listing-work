const FLASH_MAX_MS = 72 * 60 * 60 * 1000;
const RISING_MAX_MS = 21 * 24 * 60 * 60 * 1000;

function validDate(value) {
  const timestamp = Date.parse(value || '');
  return Number.isFinite(timestamp) ? timestamp : null;
}

function captures(candidate, history) {
  const own = (candidate?.observations || []).map((item) => item.capturedAt);
  const evidence = (candidate?.lifecycleEvidence?.captures || []).map((item) => item.capturedAt || item);
  const prior = (history || []).flatMap((item) => item?.observations || item?.captures || [item?.capturedAt || item]);
  return [...new Set([...own, ...evidence, ...prior].map(validDate).filter((value) => value !== null))].sort((a, b) => a - b);
}

export function classifyLifecycle(candidate, history = [], now = new Date().toISOString()) {
  const nowMs = validDate(now) || Date.now();
  const dates = captures(candidate, history);
  const declared = candidate?.lifecycle && candidate.lifecycle !== 'unknown' ? candidate.lifecycle : null;
  const span = dates.length > 1 ? dates.at(-1) - dates[0] : 0;
  const recent = dates.length ? nowMs - dates.at(-1) <= 14 * 24 * 60 * 60 * 1000 : false;
  let lifecycle = declared;
  let velocityState = 'not-comparable';
  const reasons = [];
  const caveats = [];
  if (!lifecycle) {
    if (candidate?.facets?.occasion && dates.length >= 2) {
      lifecycle = 'seasonal';
      reasons.push('occasion-linked evidence with repeated captures');
    } else if (dates.length >= 3 && span >= 14 * 24 * 60 * 60 * 1000) {
      lifecycle = 'durable';
      velocityState = recent ? 'recurring' : 'historical';
      reasons.push('comparable captures span at least two weeks');
    } else if (dates.length >= 2 && span >= 24 * 60 * 60 * 1000 && recent) {
      lifecycle = 'rising';
      velocityState = 'comparable';
      reasons.push('recent comparable captures show a growing time window');
    } else {
      lifecycle = 'unknown';
      reasons.push('one snapshot or insufficient comparable history');
      caveats.push('do-not-call-one-snapshot-rising');
    }
  } else {
    velocityState = dates.length >= 2 ? 'comparable' : 'not-comparable';
    reasons.push(`declared or source-derived lifecycle: ${lifecycle}`);
    if (dates.length < 2 && lifecycle === 'rising') caveats.push('rising-needs-comparable-history');
  }
  let expiresAt = null;
  if (lifecycle === 'flash') expiresAt = new Date(nowMs + FLASH_MAX_MS).toISOString();
  else if (lifecycle === 'rising') expiresAt = new Date(nowMs + RISING_MAX_MS).toISOString();
  else if (lifecycle === 'seasonal' && candidate?.lifecycleEvidence?.seasonEndAt) expiresAt = candidate.lifecycleEvidence.seasonEndAt;
  return { lifecycle, velocityState, expiresAt, reasons, caveats, comparableCaptureCount: dates.length, observedSpanMs: span };
}

export const LIFECYCLE_EXPIRY_MS = Object.freeze({ flash: FLASH_MAX_MS, rising: RISING_MAX_MS });
