const DEFAULT_BALANCE = Object.freeze({ flash: 4, rising: 9, durable: 7, max: 20 });
const SOCIAL_ONLY = new Set(['social-video', 'cultural-velocity', 'visual-aesthetic', 'creator-video']);

function sourceGroups(candidate) {
  return [...new Set([...(candidate.validationSourceGroups || []), ...(candidate.sourceGroups || [])])];
}
function hasBuyerUse(candidate) {
  const facets = candidate.facets || {};
  return Boolean((facets.buyer || candidate.buyer) && (facets.wearerOrUser || candidate.wearerOrUser) && (candidate.podTranslation?.productType || facets.product) && (candidate.podTranslation?.buyerUseMoment || candidate.useMoment || facets.occasion));
}
function hasCreativeDepth(candidate) {
  return candidate.creativeDepth === true || Number(candidate.creativeDepth) >= 5 || (candidate.visualExpressions || []).length >= 5;
}

export function evaluateOpportunityGate(candidate = {}) {
  const groups = sourceGroups(candidate);
  const lifecycle = candidate.lifecycle || 'unknown';
  const reasons = [];
  if (candidate.ipDecision !== 'clear-for-ideation') reasons.push('IP decision is not clear-for-ideation');
  if (candidate.nicheDecision && candidate.nicheDecision !== 'validate') reasons.push(`niche decision is ${candidate.nicheDecision}, not validate`);
  if (!hasBuyerUse(candidate)) reasons.push('buyer, wearer, product, or use moment is unclear');
  if (candidate.podTranslation?.printability === 'unknown') reasons.push('printability is unknown');
  if (!hasCreativeDepth(candidate)) reasons.push('fewer than five visual expressions are proven');
  const socialOnly = groups.length > 0 && groups.every((group) => SOCIAL_ONLY.has(group));
  if (socialOnly) reasons.push('social-only evidence cannot qualify purchase intent');
  const strongUsSource = candidate.usConfidence === 'explicit' || candidate.usConfidence === 'page';
  if (lifecycle === 'flash') {
    if (!strongUsSource) reasons.push('Flash requires one strong US-confirmed source');
    if (!candidate.expiresAt) reasons.push('Flash requires an expiry');
  } else if (['rising', 'durable'].includes(lifecycle)) {
    if (groups.length < 2) reasons.push(`${lifecycle} requires two independent semantic source groups`);
    if (!groups.some((group) => ['marketplace', 'search-language', 'search-trend'].includes(group))) reasons.push(`${lifecycle} requires search/buyer/marketplace evidence`);
  } else if (lifecycle === 'unknown') reasons.push('lifecycle is not comparable');
  if (!groups.length) reasons.push('provenance source groups are missing');
  const status = reasons.some((reason) => /IP decision|niche decision|social-only|requires expiry|requires two|not comparable|source groups are missing|unclear/.test(reason))
    ? (candidate.ipDecision !== 'clear-for-ideation' ? 'rejected' : 'needsReview')
    : 'qualified';
  return { status, reasons, sourceGroupCount: groups.length, socialOnly, lifecycle };
}

function compareCandidate(left, right) {
  const rank = (candidate) => [
    candidate.evidenceCompleteness?.sourceGroupCount || candidate.sourceGroups?.length || 0,
    candidate.evidenceCompleteness?.observationCount || candidate.observationIds?.length || 0,
    candidate.facets?.audience ? 1 : 0,
    candidate.podTranslation?.printability === 'screen-print friendly' ? 1 : 0,
  ];
  const l = rank(left); const r = rank(right);
  for (let index = 0; index < l.length; index += 1) if (l[index] !== r[index]) return r[index] - l[index];
  return String(left.candidateId).localeCompare(String(right.candidateId));
}

export function selectBalancedOpportunities(candidates = [], config = DEFAULT_BALANCE) {
  const balance = { ...DEFAULT_BALANCE, ...(config || {}) };
  const selected = [];
  const ipWatchlist = [];
  const rejected = [];
  const needsReview = [];
  const qualified = [];
  for (const candidate of candidates || []) {
    if (['watchlist', 'blocked', 'review'].includes(candidate.ipDecision)) {
      ipWatchlist.push(candidate);
      continue;
    }
    const gate = evaluateOpportunityGate(candidate);
    const withGate = { ...candidate, opportunityGate: gate };
    if (gate.status === 'qualified') qualified.push(withGate);
    else if (gate.status === 'needsReview') needsReview.push(withGate);
    else rejected.push(withGate);
  }
  const buckets = {
    flash: qualified.filter((item) => item.lifecycle === 'flash').sort(compareCandidate),
    rising: qualified.filter((item) => item.lifecycle === 'rising').sort(compareCandidate),
    durable: qualified.filter((item) => ['durable', 'seasonal'].includes(item.lifecycle)).sort(compareCandidate),
  };
  const take = (bucket, count) => { while (count > 0 && buckets[bucket].length) { selected.push(buckets[bucket].shift()); count -= 1; } };
  take('flash', balance.flash); take('rising', balance.rising); take('durable', balance.durable);
  // Fill only with already-qualified candidates from another lifecycle bucket;
  // never pad with gate failures.
  const remainder = Object.values(buckets).flat().sort(compareCandidate);
  selected.push(...remainder.slice(0, Math.max(0, balance.max - selected.length)));
  const selectedIds = new Set(selected.map((item) => item.candidateId));
  const overflow = remainder.filter((item) => !selectedIds.has(item.candidateId));
  needsReview.push(...overflow.map((item) => ({ ...item, opportunityGate: { ...item.opportunityGate, status: 'needsReview', reasons: ['qualified but outside current balanced quota'] } })));
  const targets = { flash: balance.flash, rising: balance.rising, durable: balance.durable };
  const actual = {
    flash: selected.filter((item) => item.lifecycle === 'flash').length,
    rising: selected.filter((item) => item.lifecycle === 'rising').length,
    durable: selected.filter((item) => ['durable', 'seasonal'].includes(item.lifecycle)).length,
  };
  return {
    selected,
    ipWatchlist,
    rejected,
    needsReview,
    deviation: {
      targets,
      actual,
      unfilled: Math.max(0, balance.max - selected.length),
      borrowed: Math.max(0, selected.length - Math.min(balance.max, balance.flash + balance.rising + balance.durable)),
    },
  };
}

export { DEFAULT_BALANCE };
