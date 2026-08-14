const PRODUCT_RE = /\b(shirts?|tees?|t-?shirts?|sweatshirts?|hoodies?|mugs?|tumblers?|posters?|prints?|blankets?|ornaments?|stickers?|totes?|bags?)\b/i;
const GIFT_RE = /\b(gifts?|present for|gift for)\b/i;
const PERSONALIZATION_RE = /\b(personali[sz]ed?|custom|name|year|established)\b/i;
const OCCASION_RE = /\b(birthday|graduation|christmas|xmas|retirement|anniversary|mother['’]?s day|father['’]?s day|memorial)\b/i;
const STYLE_RE = /\b(funny|humou?r|sarcastic|retro|vintage|minimal(?:ist)?|cute|floral|typography)\b/i;
const AUDIENCE_RE = /\b(nurs(?:e|es|ing)|teacher|mom|mama|dad|papa|dog mom|cat mom|mechanic|welder|farmer|veteran|grandma|grandpa)\b/i;
const SERVICE_RE = /\b(salary|jobs?|careers?|hiring|vacanc(?:y|ies)|login|portal|hotline|phone number|near me|school|college|degree|course|program|admission|license renewal)\b/i;
const UNRELATED_RE = /\b(nursery|game download|episode|watch online|wiki|walkthrough)\b/i;
const NAMED_IP_RE = /\b(disney|marvel|pokemon|star wars|barbie|harry potter|taylor swift|aew(?:\s*dynamite)?|nfl|nba|mlb|nhl|nike|adidas)\b/i;

function hasMarketplaceEvidence(signal) {
  if ((signal.sourceSummary?.sources || []).some((source) => /etsy-marketplace|marketplace-purchase/i.test(source))) return true;
  return (signal.evidenceObservations || []).some((item) => item.evidenceClass === 'marketplace');
}

export function classifyPodRelevance(signal) {
  const text = [signal?.keyword, ...(signal?.aliases || [])].filter(Boolean).join(' ').toLowerCase();
  const positiveSignals = [];
  const negativeSignals = [];
  if (PRODUCT_RE.test(text)) positiveSignals.push('pod-product');
  if (GIFT_RE.test(text)) positiveSignals.push('gift-intent');
  if (PERSONALIZATION_RE.test(text)) positiveSignals.push('personalization');
  if (OCCASION_RE.test(text)) positiveSignals.push('occasion');
  if (STYLE_RE.test(text)) positiveSignals.push('creative-style');
  if (AUDIENCE_RE.test(text)) positiveSignals.push('wearer-identity');
  if (hasMarketplaceEvidence(signal)) positiveSignals.push('marketplace-evidence');
  if (SERVICE_RE.test(text)) negativeSignals.push('service-or-navigation-intent');
  if (UNRELATED_RE.test(text)) negativeSignals.push('unrelated-language');
  if (NAMED_IP_RE.test(text)) negativeSignals.push('named-ip-term');

  const hasHardNegative = negativeSignals.some((item) => item !== 'named-ip-term');
  const hasIp = negativeSignals.includes('named-ip-term');
  const hasCommercialPodSignal = positiveSignals.some((item) => [
    'pod-product', 'gift-intent', 'personalization', 'occasion', 'marketplace-evidence',
  ].includes(item));

  let status;
  let confidence;
  if (hasIp) {
    status = 'review';
    confidence = 'high';
  } else if (hasHardNegative && !hasCommercialPodSignal) {
    status = 'irrelevant';
    confidence = 'high';
  } else if (hasHardNegative) {
    status = 'review';
    confidence = 'medium';
  } else if (hasCommercialPodSignal) {
    status = 'relevant';
    confidence = positiveSignals.includes('pod-product') || positiveSignals.includes('marketplace-evidence') ? 'high' : 'medium';
  } else if (positiveSignals.includes('wearer-identity') || positiveSignals.includes('creative-style')) {
    status = 'review';
    confidence = 'medium';
  } else {
    status = 'irrelevant';
    confidence = 'medium';
  }

  const reasons = [];
  if (positiveSignals.length) reasons.push(`positive: ${positiveSignals.join(', ')}`);
  if (negativeSignals.length) reasons.push(`negative: ${negativeSignals.join(', ')}`);
  if (!reasons.length) reasons.push('no POD product, buyer, occasion, style, or marketplace evidence');
  return { status, confidence, reasons, positiveSignals, negativeSignals };
}

export function attachRelevanceDecisions(records) {
  return (records || []).map((record) => ({
    ...record,
    relevance: classifyPodRelevance(record),
  }));
}
