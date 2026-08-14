const SCORE_FIELDS = [
  'sourceDiversity',
  'recency',
  'purchaseIntent',
  'marketplaceEvidence',
  'trendSustainability',
  'buyerClarity',
  'productFit',
  'creativeDepth',
  'risk',
];

const NAMED_IP_RE = /\b(disney|marvel|pokemon|star wars|nike|adidas|aew(?:\s*dynamite)?|nfl|nba|mlb|nhl|taylor swift|barbie|harry potter)\b/i;
const MEDICAL_CLAIM_RE = /\b(cures?|heals?|treats?|prevents?|guaranteed recovery)\b/i;
const SENSITIVE_RE = /\b(memorial|grief|cancer|autism|religion|christian|muslim|democrat|republican|election|kids?|children)\b/i;
const SOCIAL_RE = /^(tiktok|reddit|pinterest|youtube|x-|instagram)/i;
const MARKETPLACE_RE = /etsy-marketplace|etsyMarketplace|marketplace-purchase/i;

export function validateScoreVector(scores) {
  const errors = [];
  for (const field of SCORE_FIELDS) {
    const value = scores?.[field];
    if (!Number.isFinite(value) || value < 0 || value > 5) {
      errors.push(`scores.${field} must be between 0 and 5`);
    }
  }
  return errors;
}

function ideaText(idea) {
  return [
    idea.title,
    idea.audience,
    idea.creativeBrief?.hook,
    idea.creativeBrief?.visualDirection,
    ...(idea.creativeBrief?.avoid || []),
    ...(idea.evidence?.reasons || []),
  ].join(' ');
}

export function evaluateIdea(input) {
  const idea = structuredClone(input);
  const text = ideaText(idea);
  const sources = [...new Set(idea.evidence?.sourceTypes || [])];
  const vector = idea.evidenceVector || {};
  const independentDimensions = [
    ['search', vector.searchLanguage],
    ['trend', vector.trendDirection],
    ['discussion', vector.discussionDepth],
    ['social', vector.socialAttention],
    ['cultural', vector.culturalVelocity],
  ].filter(([, dimension]) => dimension?.state === 'supported' && dimension.observationIds?.length > 0);
  const onlySocial = independentDimensions.length > 0
    && independentDimensions.every(([name]) => ['discussion', 'social', 'cultural'].includes(name));
  const hasMarketplace = vector.purchaseIntent?.state === 'supported';
  const hasIndependentEvidence = independentDimensions.some(([name, dimension]) =>
    name !== 'cultural' || dimension.confidence === 'high');
  const exactCopy = idea.evidence?.caveats?.includes('exact-artwork-copy');
  const suspiciousPhrase = idea.evidence?.caveats?.includes('ip-phrase-review');

  const gates = {
    ipRisk: NAMED_IP_RE.test(text) || exactCopy ? 'fail' : (suspiciousPhrase ? 'review' : 'pass'),
    sensitiveContent: MEDICAL_CLAIM_RE.test(text) ? 'fail' : (SENSITIVE_RE.test(text) ? 'review' : 'pass'),
    buyerClarity: !idea.buyer || /review-required|unclear/i.test(idea.buyer) ? 'fail' : 'pass',
    productFit: !idea.productTypes?.length || idea.productTypes.some((item) => /review-required/i.test(item))
      ? 'fail' : 'pass',
    creativeDepth: !idea.creativeBrief?.hook || !idea.creativeBrief?.visualDirection ? 'fail' : 'pass',
    singleSourceTrend: sources.length === 1 && SOCIAL_RE.test(sources[0]) ? 'review' : 'pass',
    purchaseIntent: hasMarketplace ? 'pass' : (onlySocial ? 'review' : 'fail'),
    podRelevance: idea.evidence?.relevanceStatus === 'review' ? 'review'
      : idea.evidence?.relevanceStatus === 'irrelevant' ? 'fail' : 'pass',
  };

  const rejectionReasons = [];
  if (gates.ipRisk === 'fail') rejectionReasons.push('IP/copyright hard gate failed');
  if (gates.sensitiveContent === 'fail') rejectionReasons.push('Sensitive-content hard gate failed');
  if (gates.buyerClarity === 'fail') rejectionReasons.push('Buyer is unclear');
  if (gates.productFit === 'fail') rejectionReasons.push('Product fit is unclear');
  if (gates.creativeDepth === 'fail') rejectionReasons.push('Creative depth is insufficient');
  if (gates.purchaseIntent === 'fail') rejectionReasons.push('No purchase-intent or marketplace evidence');
  if (gates.podRelevance === 'fail') rejectionReasons.push('Keyword intent is not relevant to POD');

  const hardFailure = Object.values(gates).includes('fail');
  const needsReview = Object.values(gates).includes('review');
  idea.gates = gates;
  idea.rejectionReasons = rejectionReasons;
  idea.status = hardFailure
    ? 'rejected'
    : (!needsReview && hasMarketplace && hasIndependentEvidence ? 'research-qualified' : 'hypothesis');
  return idea;
}

export function evaluateIdeas(ideas) {
  return (ideas || []).map(evaluateIdea).sort((a, b) => a.ideaId.localeCompare(b.ideaId));
}

// New discovery runs use explicit lifecycle/source-group gates. The legacy
// idea-card evaluator above remains unchanged for pod-keyword-signal v1/v2.
export { evaluateOpportunityGate } from './select-opportunities.mjs';
