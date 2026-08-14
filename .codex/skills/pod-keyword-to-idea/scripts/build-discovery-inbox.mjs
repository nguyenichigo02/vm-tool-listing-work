import { createHash } from 'node:crypto';

import { validateDiscoveryCandidate } from './discovery-contracts.mjs';
import { scoreNicheCandidate } from './niche-scorecard.mjs';
import { independentSourceGroups, sourceGroupForObservation } from './source-groups.mjs';

const NAMED_IP_RE = /\b(disney|marvel|pokemon|star wars|barbie|harry potter|taylor swift|aew(?:\s*dynamite)?|nfl|nba|mlb|nhl|nike|adidas|trump|biden)\b/i;
const OCCASIONS = [
  ['graduation', /\bgraduat(?:ion|e|ed)\b/i], ['birthday', /\bbirthday\b/i], ['retirement', /\bretire(?:ment|d)\b/i],
  ['christmas', /\bchristmas|xmas\b/i], ['wedding', /\bwedding|bride|groom\b/i], ['group-run', /\bgroup run|run club\b/i],
];
const AUDIENCES = [
  ['teacher', /\bteachers?|educator\b/i], ['nurse', /\bnurses?|nursing\b/i], ['runner', /\brunners?|run club\b/i],
  ['dog-owner', /\bdog mom|dog dad|dog owner\b/i], ['cat-owner', /\bcat mom|cat dad|cat owner\b/i], ['parent', /\bmoms?|dads?|parent\b/i],
];
const EMOTIONS = [['humor', /\bfunny|humou?r|sarcastic|chaos|lol\b/i], ['belonging', /\bpride|community|club|squad|team\b/i], ['care', /\blove|support|heart\b/i]];
const PRODUCT_RE = /\bshirt|tee|t-shirt|hoodie|sweatshirt|apparel\b/i;
const PERSONALIZATION_RE = /\bcustom|personaliz|name|year|est\.?\s*\d{4}\b/i;

function normalizePhrase(value) {
  const normalized = String(value || '').replace(/^#/, '').replace(/[“”"']/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  return (normalized.match(/[\p{L}\p{N}]/gu) || []).length >= 2 ? normalized : '';
}

function stableId(value) {
  return `cand_${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

function firstMatch(text, patterns) {
  return patterns.find(([, pattern]) => pattern.test(text))?.[0] || null;
}

function phraseForObservation(observation) {
  return observation.keywordRaw
    || observation.rawEvidence?.displayedSearchLabel
    || observation.rawEvidence?.title
    || observation.rawEvidence?.label
    || observation.rawEvidence?.phrase
    || observation.query
    || '';
}

function facetsFor(text) {
  const audience = firstMatch(text, AUDIENCES);
  const occasion = firstMatch(text, OCCASIONS);
  const emotion = firstMatch(text, EMOTIONS);
  const personalization = PERSONALIZATION_RE.test(text) ? 'customizable identity' : null;
  return {
    audience,
    buyer: occasion || personalization ? 'gift-giver-or-self' : audience ? 'self' : null,
    wearerOrUser: audience,
    occasion,
    emotion,
    product: PRODUCT_RE.test(text) ? 'graphic tee' : 'POD apparel tee',
    personalization,
  };
}

function rawTextFor(observation) {
  return [phraseForObservation(observation), observation.rawEvidence?.description, observation.rawEvidence?.displayedTitle, observation.rawEvidence?.title, observation.rawEvidence?.label]
    .filter(Boolean).join(' ');
}

function groupKey(text, facets) {
  return [text, facets.audience || '', facets.buyer || '', facets.wearerOrUser || '', facets.occasion || '', facets.personalization || ''].join('|');
}

export function buildDiscoveryInbox(observations = [], options = {}) {
  const groups = new Map();
  const filterInclude = (options.filters?.include || []).map(normalizePhrase).filter(Boolean);
  const filterExclude = (options.filters?.exclude || []).map(normalizePhrase).filter(Boolean);
  for (const observation of observations || []) {
    if (!observation?.observationId) continue;
    const rawPhrase = phraseForObservation(observation);
    const normalized = normalizePhrase(rawPhrase);
    if (!normalized) continue;
    const text = normalizePhrase(rawTextFor(observation));
    const facets = facetsFor(text);
    const key = groupKey(normalized, facets);
    const current = groups.get(key) || {
      rawPhrases: [], observationIds: [], observations: [], sourceGroups: new Set(),
      normalized, facets,
    };
    current.rawPhrases.push(rawPhrase);
    current.observationIds.push(observation.observationId);
    current.observations.push(observation);
    const sourceGroup = sourceGroupForObservation(observation);
    if (sourceGroup) current.sourceGroups.add(sourceGroup);
    groups.set(key, current);
  }

  const candidates = [];
  for (const current of groups.values()) {
    const sourceGroups = [...current.sourceGroups].sort();
    const filterMatches = filterInclude.filter((term) => current.normalized.includes(term));
    const filterExclusions = filterExclude.filter((term) => current.normalized.includes(term));
    const namedIp = NAMED_IP_RE.test(current.normalized);
    const unverifiedCulturalHashtag = !namedIp
      && sourceGroups.includes('cultural-velocity')
      && current.rawPhrases.some((phrase) => String(phrase).trim().startsWith('#'));
    const ipDecision = namedIp ? 'watchlist' : unverifiedCulturalHashtag ? 'review' : 'clear-for-ideation';
    const candidate = scoreNicheCandidate({
      schemaVersion: 'pod-discovery-candidate/v1',
      candidateId: stableId(groupKey(current.normalized, current.facets)),
      theme: current.normalized,
      rawPhrases: [...new Set(current.rawPhrases)].sort(),
      observationIds: [...new Set(current.observationIds)].sort(),
      sourceGroups,
      usConfidence: current.observations.some((item) => item.geoConfidence === 'explicit') ? 'explicit'
        : current.observations.some((item) => item.geoConfidence === 'page') ? 'page' : 'unknown',
      lifecycle: 'unknown',
      lifecycleEvidence: { comparableCaptures: current.observations.length, independentSourceGroups: sourceGroups.length },
      facets: current.facets,
      podTranslation: { productType: 'POD apparel tee', buyerUseMoment: current.facets.occasion || 'daily identity wear', printability: 'text or simple vector print' },
      ipDecision,
      ipReasons: ipDecision === 'watchlist'
        ? ['named or protected reference requires manual review']
        : ipDecision === 'review' ? ['source-wide X hashtag requires entity and IP review'] : [],
      qualificationReasons: [
        sourceGroups.length > 1 ? `observed across ${sourceGroups.length} independent source groups` : 'raw source evidence retained for validation',
        current.facets.audience ? `wearer identified as ${current.facets.audience}` : 'buyer/wearer facet needs validation',
      ],
      caveats: [
        sourceGroups.every((group) => ['social-video', 'cultural-velocity', 'visual-aesthetic', 'creator-video'].includes(group))
          ? 'social-only-evidence-is-not-purchase-intent' : null,
      ].filter(Boolean),
      filterMatches,
      filterExclusions,
    }, current.observations);
    const validation = validateDiscoveryCandidate(candidate);
    if (!validation.ok) throw new TypeError(`Invalid discovery candidate ${candidate.candidateId}: ${validation.errors.join('; ')}`);
    candidates.push(candidate);
  }
  return candidates.sort((left, right) => left.candidateId.localeCompare(right.candidateId));
}

export { normalizePhrase };
