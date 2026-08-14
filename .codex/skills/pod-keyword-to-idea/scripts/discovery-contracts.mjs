const DISCOVERY_SCHEMA = 'pod-discovery-run/v1';
const ENRICHED_SCHEMA = 'pod-enriched-run/v1';
const CANDIDATE_SCHEMA = 'pod-discovery-candidate/v1';
const VALIDATION_SCHEMA = 'pod-validation-plan/v1';
const OPPORTUNITY_SCHEMA = 'pod-design-opportunity/v1';
const PROMPT_SCHEMA = 'pod-prompt-pack/v1';

const SOURCE_GROUPS = new Set([
  'search-trend', 'community', 'social-video', 'cultural-velocity',
  'visual-aesthetic', 'creator-video', 'marketplace', 'search-language',
]);
const LIFECYCLES = new Set(['flash', 'rising', 'durable', 'seasonal', 'unknown']);
const IP_DECISIONS = new Set(['clear-for-ideation', 'review', 'watchlist', 'blocked']);
const US_CONFIDENCE = new Set(['explicit', 'page', 'unknown']);
const NICHE_FAMILIES = new Set(['profession-workplace', 'hobby-outdoor', 'pet-owner', 'family-relationship', 'regional-local', 'lifestyle-routine', 'recurring-occasion', 'culture-meme-safe', 'unknown']);
const NICHE_DECISIONS = new Set(['validate', 'hold', 'quarantine']);
const EVIDENCE_STATUSES = new Set(['observed', 'inferred', 'missing']);
const NICHE_SCORE_AXES = ['buyerClarity', 'purchaseIntent', 'durability', 'competitionGap', 'designability', 'subnicheDepth', 'ipSafety', 'economicsEvidence'];
const ROUTE_TYPES = [
  'typography-first', 'badge-emblem', 'original-mascot',
  'visual-metaphor', 'personalization-experimental',
];

function isObject(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
function nonEmptyString(value) { return typeof value === 'string' && value.trim().length > 0; }
function stringArray(value) { return Array.isArray(value) && value.every(nonEmptyString); }
function iso(value) { return typeof value === 'string' && Number.isFinite(Date.parse(value)); }
function httpUrl(value) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol); } catch { return false; }
}
function addUnknownKeys(value, allowed, path, errors) {
  if (!isObject(value)) return;
  for (const key of Object.keys(value)) if (!allowed.has(key)) errors.push(`${path}.${key} is not allowed`);
}
function targetErrors(value, path = 'targetMarket') {
  const errors = [];
  if (!isObject(value)) return [`${path} must be an object`];
  if (value.geo !== 'US') errors.push(`${path}.geo must be US`);
  if (value.locale !== 'en-US') errors.push(`${path}.locale must be en-US`);
  if (value.currency !== 'USD') errors.push(`${path}.currency must be USD`);
  return errors;
}
function result(errors) { return { ok: errors.length === 0, errors }; }

function validatePreset(value, path, errors) {
  if (!isObject(value)) { errors.push(`${path} must be an object`); return; }
  if (value.id !== 'us-broad-niche') errors.push(`${path}.id must be us-broad-niche`);
  for (const field of ['version', 'label']) if (!nonEmptyString(value[field])) errors.push(`${path}.${field} is required`);
  if (!stringArray(value.coverageBuckets) || !value.coverageBuckets.length) errors.push(`${path}.coverageBuckets must be a non-empty string array`);
  addUnknownKeys(value, new Set(['id', 'version', 'label', 'coverageBuckets']), path, errors);
}

export function sourceGroupForObservation(observation) {
  return typeof observation?.sourceGroup === 'string' && SOURCE_GROUPS.has(observation.sourceGroup)
    ? observation.sourceGroup
    : null;
}

export function validateDiscoveryHeader(value) {
  const errors = [];
  if (!isObject(value)) return result(['run header must be an object']);
  if (value.schemaVersion !== DISCOVERY_SCHEMA) errors.push(`schemaVersion must be ${DISCOVERY_SCHEMA}`);
  if (value.recordType !== 'run-header') errors.push('recordType must be run-header');
  for (const field of ['runId', 'discoveryRunId', 'extensionVersion', 'planId']) {
    if (!nonEmptyString(value[field])) errors.push(`${field} is required`);
  }
  errors.push(...targetErrors(value.targetMarket));
  if (!['planned', 'running', 'stopping', 'stopped', 'completed', 'needs_attention'].includes(value.status)) errors.push('status is unsupported');
  if (!iso(value.startedAt)) errors.push('startedAt must be an ISO timestamp');
  if (value.endedAt !== null && !iso(value.endedAt)) errors.push('endedAt must be an ISO timestamp or null');
  if (!Number.isInteger(value.cursor) || value.cursor < 0) errors.push('cursor must be a non-negative integer');
  if (!Number.isInteger(value.observationCount) || value.observationCount < 0) errors.push('observationCount must be a non-negative integer');
  if (value.runType !== undefined && !['full', 'retry-cumulative', 'legacy-retry-partial'].includes(value.runType)) errors.push('runType is unsupported');
  if (value.rootRunId !== undefined && !nonEmptyString(value.rootRunId)) errors.push('rootRunId must be a non-empty string');
  if (value.parentRunId !== undefined && value.parentRunId !== null && !nonEmptyString(value.parentRunId)) errors.push('parentRunId must be a non-empty string or null');
  if (value.inheritedObservationCount !== undefined && (!Number.isInteger(value.inheritedObservationCount) || value.inheritedObservationCount < 0)) errors.push('inheritedObservationCount must be a non-negative integer');
  if (!Array.isArray(value.sourceRuns)) errors.push('sourceRuns must be an array');
  if (!Array.isArray(value.warnings) || !value.warnings.every((warning) => typeof warning === 'string')) errors.push('warnings must be an array of strings');
  if (value.preset !== undefined) validatePreset(value.preset, 'header.preset', errors);
  addUnknownKeys(value, new Set(['schemaVersion', 'recordType', 'mode', 'runId', 'discoveryRunId', 'extensionVersion', 'planId', 'preset', 'runType', 'rootRunId', 'parentRunId', 'inheritedObservationCount', 'status', 'targetMarket', 'startedAt', 'endedAt', 'cursor', 'observationCount', 'sourceRuns', 'warnings']), 'header', errors);
  if (value.mode !== 'discovery') errors.push('mode must be discovery');
  return result(errors);
}

export function validateDiscoveryObservation(value) {
  const errors = [];
  if (!isObject(value)) return result(['discovery observation must be an object']);
  if (value.schemaVersion !== 'pod-observation/v1') errors.push('schemaVersion must be pod-observation/v1');
  if (value.mode !== 'discovery') errors.push('mode must be discovery');
  if (!nonEmptyString(value.observationId)) errors.push('observationId is required');
  if (!nonEmptyString(value.source)) errors.push('source is required');
  if (!SOURCE_GROUPS.has(value.sourceGroup)) errors.push('sourceGroup must be a recognized semantic source group');
  if (!nonEmptyString(value.sourceType)) errors.push('sourceType is required');
  if (!httpUrl(value.sourceUrl)) errors.push('sourceUrl must be an absolute http(s) URL');
  if (!iso(value.capturedAt)) errors.push('capturedAt must be an ISO timestamp');
  if (!US_CONFIDENCE.has(value.geoConfidence)) errors.push('geoConfidence must be explicit, page, or unknown');
  if (value.geo != null && value.geo !== 'US') errors.push('geo must be US or null');
  if (!isObject(value.metrics)) errors.push('metrics must be an object');
  if (!isObject(value.rawEvidence)) errors.push('rawEvidence must be an object');
  if (!Array.isArray(value.warnings) || !value.warnings.every((item) => typeof item === 'string')) errors.push('warnings must be an array of strings');
  addUnknownKeys(value, new Set(['schemaVersion', 'observationId', 'source', 'sourceGroup', 'sourceType', 'keywordRaw', 'keywordNormalized', 'query', 'sourceUrl', 'capturedAt', 'locale', 'geo', 'geoConfidence', 'metrics', 'rawEvidence', 'warnings', 'mode']), 'observation', errors);
  return result(errors);
}

export function validateDiscoveryRecord(value) {
  return value?.recordType === 'run-header' ? validateDiscoveryHeader(value) : validateDiscoveryObservation(value);
}

export function validateEnrichedHeader(value) {
  const errors = [];
  if (!isObject(value)) return result(['enriched run header must be an object']);
  if (value.schemaVersion !== ENRICHED_SCHEMA) errors.push(`schemaVersion must be ${ENRICHED_SCHEMA}`);
  if (value.recordType !== 'run-header') errors.push('recordType must be run-header');
  for (const field of ['runId', 'discoveryRunId', 'validationPlanId', 'extensionVersion']) if (!nonEmptyString(value[field])) errors.push(`${field} is required`);
  errors.push(...targetErrors(value.targetMarket));
  if (!['planned', 'running', 'stopping', 'stopped', 'completed', 'needs_attention'].includes(value.status)) errors.push('status is unsupported');
  if (!iso(value.startedAt)) errors.push('startedAt must be an ISO timestamp');
  if (value.endedAt !== null && !iso(value.endedAt)) errors.push('endedAt must be an ISO timestamp or null');
  if (!Array.isArray(value.sourceRuns)) errors.push('sourceRuns must be an array');
  if (!Array.isArray(value.warnings) || !value.warnings.every((warning) => typeof warning === 'string')) errors.push('warnings must be an array of strings');
  addUnknownKeys(value, new Set(['schemaVersion', 'recordType', 'mode', 'runId', 'discoveryRunId', 'validationPlanId', 'extensionVersion', 'status', 'targetMarket', 'startedAt', 'endedAt', 'cursor', 'observationCount', 'observationIds', 'candidateIds', 'sourceRuns', 'warnings']), 'header', errors);
  if (value.mode !== 'validation') errors.push('mode must be validation');
  return result(errors);
}

export function validateEnrichedObservation(value) {
  const baseValue = { ...value };
  delete baseValue.candidateId;
  const base = validateDiscoveryObservation({ ...baseValue, mode: 'discovery' });
  const errors = base.errors.filter((error) => !error.includes('mode must be discovery'));
  if (value?.mode !== 'validation') errors.push('mode must be validation');
  if (!nonEmptyString(value?.candidateId)) errors.push('candidateId is required');
  return result(errors);
}

export function validateValidationPlan(value) {
  const errors = [];
  if (!isObject(value)) return result(['validation plan must be an object']);
  if (value.schemaVersion !== VALIDATION_SCHEMA) errors.push(`schemaVersion must be ${VALIDATION_SCHEMA}`);
  for (const field of ['planId', 'discoveryRunId', 'createdAt']) if (!nonEmptyString(value[field])) errors.push(`${field} is required`);
  errors.push(...targetErrors(value.targetMarket));
  if (!Array.isArray(value.candidates) || !value.candidates.length) errors.push('candidates must be a non-empty array');
  if (!Array.isArray(value.steps) || !value.steps.length) errors.push('steps must be a non-empty array');
  const ids = new Set();
  for (const [index, step] of (value.steps || []).entries()) {
    if (!isObject(step)) { errors.push(`steps[${index}] must be an object`); continue; }
    for (const field of ['id', 'candidateId', 'source', 'sourceGroup', 'query', 'mode']) if (!nonEmptyString(step[field])) errors.push(`steps[${index}].${field} is required`);
    if (!SOURCE_GROUPS.has(step.sourceGroup)) errors.push(`steps[${index}].sourceGroup is unsupported`);
    if (ids.has(step.id)) errors.push(`steps[${index}].id is duplicated`); ids.add(step.id);
    if (!Number.isInteger(step.delayMs) || step.delayMs < 0) errors.push(`steps[${index}].delayMs must be a non-negative integer`);
    addUnknownKeys(step, new Set(['id', 'candidateId', 'source', 'sourceGroup', 'query', 'mode', 'delayMs', 'url']), `steps[${index}]`, errors);
  }
  if (value.manualReview !== undefined && !stringArray(value.manualReview)) errors.push('manualReview must be an array of strings');
  addUnknownKeys(value, new Set(['schemaVersion', 'planId', 'discoveryRunId', 'targetMarket', 'createdAt', 'candidates', 'steps', 'manualReview']), 'plan', errors);
  return result(errors);
}

function validateFacetObject(value, path, errors) {
  if (!isObject(value)) { errors.push(`${path} must be an object`); return; }
  for (const field of ['audience', 'buyer', 'wearerOrUser', 'occasion', 'emotion', 'product', 'personalization']) {
    if (value[field] !== null && !nonEmptyString(value[field])) errors.push(`${path}.${field} must be a string or null`);
  }
}

function validateNicheDefinition(value, path, errors) {
  if (!isObject(value)) { errors.push(`${path} must be an object`); return; }
  if (!NICHE_FAMILIES.has(value.family)) errors.push(`${path}.family is unsupported`);
  for (const field of ['buyer', 'wearer', 'identityOrOccasion', 'product', 'creativeAngle']) {
    if (value[field] !== null && !nonEmptyString(value[field])) errors.push(`${path}.${field} must be a string or null`);
  }
  addUnknownKeys(value, new Set(['family', 'buyer', 'wearer', 'identityOrOccasion', 'product', 'creativeAngle']), path, errors);
}

function validateNicheScorecard(value, path, errors) {
  if (!isObject(value)) { errors.push(`${path} must be an object`); return; }
  for (const axis of NICHE_SCORE_AXES) {
    const entry = value[axis];
    if (!isObject(entry)) { errors.push(`${path}.${axis} must be an object`); continue; }
    if (!Number.isInteger(entry.score) || entry.score < 0 || entry.score > 5) errors.push(`${path}.${axis}.score must be an integer from 0 to 5`);
    if (!EVIDENCE_STATUSES.has(entry.evidenceStatus)) errors.push(`${path}.${axis}.evidenceStatus is unsupported`);
    if (!stringArray(entry.reasons) || !entry.reasons.length) errors.push(`${path}.${axis}.reasons must be a non-empty string array`);
    addUnknownKeys(entry, new Set(['score', 'evidenceStatus', 'reasons']), `${path}.${axis}`, errors);
  }
  addUnknownKeys(value, new Set(NICHE_SCORE_AXES), path, errors);
}

export function validateDiscoveryCandidate(value) {
  const errors = [];
  if (!isObject(value)) return result(['candidate must be an object']);
  if (value.schemaVersion !== CANDIDATE_SCHEMA) errors.push(`schemaVersion must be ${CANDIDATE_SCHEMA}`);
  if (!nonEmptyString(value.candidateId)) errors.push('candidateId is required');
  if (!nonEmptyString(value.theme)) errors.push('theme is required');
  if (!stringArray(value.observationIds) || !value.observationIds.length) errors.push('observationIds must be a non-empty string array');
  if (!stringArray(value.sourceGroups) || !value.sourceGroups.length || value.sourceGroups.some((group) => !SOURCE_GROUPS.has(group))) errors.push('sourceGroups must contain recognized groups');
  if (!US_CONFIDENCE.has(value.usConfidence)) errors.push('usConfidence is unsupported');
  if (!LIFECYCLES.has(value.lifecycle)) errors.push('lifecycle is unsupported');
  validateFacetObject(value.facets, 'facets', errors);
  validateNicheDefinition(value.nicheDefinition, 'nicheDefinition', errors);
  validateNicheScorecard(value.nicheScorecard, 'nicheScorecard', errors);
  if (!NICHE_DECISIONS.has(value.nicheDecision)) errors.push('nicheDecision is unsupported');
  if (!stringArray(value.nicheDecisionReasons) || !value.nicheDecisionReasons.length) errors.push('nicheDecisionReasons must be a non-empty string array');
  if (!isObject(value.podTranslation)) errors.push('podTranslation must be an object');
  else {
    for (const field of ['productType', 'buyerUseMoment', 'printability']) if (!nonEmptyString(value.podTranslation[field])) errors.push(`podTranslation.${field} is required`);
  }
  if (!IP_DECISIONS.has(value.ipDecision)) errors.push('ipDecision is unsupported');
  if (!stringArray(value.qualificationReasons) || !value.qualificationReasons.length) errors.push('qualificationReasons must be a non-empty string array');
  if (!Array.isArray(value.caveats) || !value.caveats.every((item) => typeof item === 'string')) errors.push('caveats must be an array of strings');
  addUnknownKeys(value, new Set(['schemaVersion', 'candidateId', 'theme', 'rawPhrases', 'observationIds', 'sourceGroups', 'usConfidence', 'lifecycle', 'lifecycleEvidence', 'facets', 'nicheDefinition', 'nicheScorecard', 'nicheDecision', 'nicheDecisionReasons', 'podTranslation', 'ipDecision', 'ipReasons', 'qualificationReasons', 'caveats', 'filterMatches', 'filterExclusions']), 'candidate', errors);
  return result(errors);
}

function validateRoutes(routes, path, errors) {
  if (!Array.isArray(routes) || routes.length !== ROUTE_TYPES.length) { errors.push(`${path} must contain exactly five routes`); return; }
  const types = new Set(); const mechanics = new Set();
  routes.forEach((route, index) => {
    if (!isObject(route)) { errors.push(`${path}[${index}] must be an object`); return; }
    if (!ROUTE_TYPES.includes(route.type)) errors.push(`${path}[${index}].type is unsupported`);
    if (types.has(route.type)) errors.push(`${path}[${index}].type is duplicated`); types.add(route.type);
    if (!nonEmptyString(route.compositionMechanic)) errors.push(`${path}[${index}].compositionMechanic is required`);
    else if (mechanics.has(route.compositionMechanic)) errors.push(`${path}[${index}] repeats compositionMechanic`);
    else mechanics.add(route.compositionMechanic);
    for (const field of ['premise', 'hierarchy', 'typography', 'assetDirection', 'garmentPlacement', 'printConstraints', 'thumbnailCheck']) if (!nonEmptyString(route[field])) errors.push(`${path}[${index}].${field} is required`);
    if (route.hook !== null && route.hook !== undefined && typeof route.hook !== 'string') errors.push(`${path}[${index}].hook must be a string or null`);
  });
  if (types.size !== ROUTE_TYPES.length) errors.push(`${path} must cover all approved route types`);
}

export function validateDesignOpportunity(value) {
  const errors = [];
  if (!isObject(value)) return result(['design opportunity must be an object']);
  if (value.schemaVersion !== OPPORTUNITY_SCHEMA) errors.push(`schemaVersion must be ${OPPORTUNITY_SCHEMA}`);
  for (const field of ['opportunityId', 'candidateId', 'lifecycle', 'premise', 'buyer', 'wearerOrUser', 'useMoment']) if (!nonEmptyString(value[field])) errors.push(`${field} is required`);
  if (!LIFECYCLES.has(value.lifecycle)) errors.push('lifecycle is unsupported');
  if (!stringArray(value.observationIds) || !value.observationIds.length) errors.push('observationIds must be a non-empty string array');
  if (!IP_DECISIONS.has(value.ipDecision) || value.ipDecision !== 'clear-for-ideation') errors.push('ipDecision must be clear-for-ideation');
  if (!stringArray(value.qualificationReasons) || !value.qualificationReasons.length) errors.push('qualificationReasons must be a non-empty string array');
  if (!Array.isArray(value.caveats) || !value.caveats.every((item) => typeof item === 'string')) errors.push('caveats must be an array of strings');
  validateRoutes(value.routes, 'routes', errors);
  if (!isObject(value.lightDarkTokens)) errors.push('lightDarkTokens is required');
  addUnknownKeys(value, new Set(['schemaVersion', 'opportunityId', 'candidateId', 'lifecycle', 'expiresAt', 'premise', 'buyer', 'wearerOrUser', 'useMoment', 'observationIds', 'ipDecision', 'qualificationReasons', 'caveats', 'routes', 'lightDarkTokens', 'competitorEvidence']), 'opportunity', errors);
  return result(errors);
}

export function validatePromptPack(value) {
  const errors = [];
  if (!isObject(value)) return result(['prompt pack must be an object']);
  if (value.schemaVersion !== PROMPT_SCHEMA) errors.push(`schemaVersion must be ${PROMPT_SCHEMA}`);
  if (!nonEmptyString(value.opportunityId)) errors.push('opportunityId is required');
  if (!isObject(value.canonical)) errors.push('canonical prompt is required');
  if (!isObject(value.adapters)) errors.push('adapters are required');
  else for (const model of ['chatgpt-image', 'ideogram', 'midjourney']) if (!isObject(value.adapters[model])) errors.push(`adapters.${model} is required`);
  if (!isObject(value.light) || !isObject(value.dark)) errors.push('light and dark token variants are required');
  addUnknownKeys(value, new Set(['schemaVersion', 'opportunityId', 'canonical', 'adapters', 'light', 'dark', 'provenanceWarnings']), 'promptPack', errors);
  return result(errors);
}

export const DISCOVERY_CONTRACT_VERSIONS = Object.freeze({
  DISCOVERY_SCHEMA, ENRICHED_SCHEMA, CANDIDATE_SCHEMA, VALIDATION_SCHEMA, OPPORTUNITY_SCHEMA, PROMPT_SCHEMA,
});
export const APPROVED_ROUTE_TYPES = Object.freeze([...ROUTE_TYPES]);
