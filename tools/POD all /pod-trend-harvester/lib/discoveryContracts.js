import { canonicalSourceId } from './sourceRegistry.js';

export const DISCOVERY_SCHEMA_VERSION = 'pod-discovery-plan/v1';

const VALIDATION_SCHEMA_VERSION = 'pod-validation-plan/v1';
const US_TARGET_MARKET = Object.freeze({ geo: 'US', locale: 'en-US', currency: 'USD' });
const CANDIDATE_LIFECYCLES = new Set(['flash', 'rising', 'durable', 'seasonal', 'unknown']);
const DISCOVERY_PRESET_ID = 'us-broad-niche';

export const SOURCE_GROUPS = Object.freeze({
  'google-trends': 'search-trend',
  reddit: 'community',
  tiktok: 'social-video',
  x: 'cultural-velocity',
  pinterest: 'visual-aesthetic',
  youtube: 'creator-video',
  'etsy-autocomplete': 'marketplace',
  'etsy-marketplace': 'marketplace',
  'google-autocomplete': 'search-language',
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/.exec(value);
  if (!match) return false;

  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    && parsed.getUTCFullYear() === Number(match[1])
    && parsed.getUTCMonth() + 1 === Number(match[2])
    && parsed.getUTCDate() === Number(match[3])
    && parsed.getUTCHours() === Number(match[4])
    && parsed.getUTCMinutes() === Number(match[5])
    && parsed.getUTCSeconds() === Number(match[6])
    && (match[7] === undefined || parsed.getUTCMilliseconds() === Number(match[7]));
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function requiredString(value, path, errors) {
  if (typeof value !== 'string' || !value.trim()) errors.push(`${path} must be a non-empty string`);
}

function validateTargetMarket(value, errors) {
  if (!isPlainObject(value)) {
    errors.push('targetMarket must be an object');
    return;
  }
  for (const [key, expected] of Object.entries(US_TARGET_MARKET)) {
    if (value[key] !== expected) errors.push(`targetMarket.${key} must equal ${expected}`);
  }
}

function validateDiscoveryPreset(value, errors) {
  if (!isPlainObject(value)) {
    errors.push('preset must be an object');
    return;
  }
  if (value.id !== DISCOVERY_PRESET_ID) errors.push(`preset.id must equal ${DISCOVERY_PRESET_ID}`);
  requiredString(value.version, 'preset.version', errors);
  requiredString(value.label, 'preset.label', errors);
  if (!Array.isArray(value.coverageBuckets) || value.coverageBuckets.length === 0
    || value.coverageBuckets.some((bucket) => typeof bucket !== 'string' || !bucket.trim())) {
    errors.push('preset.coverageBuckets must be a non-empty string array');
  }
}

function validateCanonicalSource(step, path, errors) {
  const canonical = canonicalSourceId(step.source);
  if (!canonical) {
    errors.push(`${path}.source must be a supported source`);
    return;
  }
  if (canonical !== step.source) errors.push(`${path}.source must use the canonical source ID`);

  const sourceGroup = SOURCE_GROUPS[canonical] || null;
  if (!sourceGroup) {
    errors.push(`${path}.source must have a semantic source group`);
    return;
  }
  if (step.sourceGroup !== sourceGroup) {
    errors.push(`${path}.sourceGroup must equal ${sourceGroup}`);
  }
}

function validateSteps(steps, { validation }, errors) {
  if (!Array.isArray(steps) || steps.length === 0) {
    errors.push('steps must be a non-empty array');
    return;
  }

  const stepIds = new Set();
  for (const [index, step] of steps.entries()) {
    const path = `steps[${index}]`;
    if (!isPlainObject(step)) {
      errors.push(`${path} must be an object`);
      continue;
    }
    requiredString(step.id, `${path}.id`, errors);
    if (stepIds.has(step.id)) errors.push(`${path}.id must be unique`);
    stepIds.add(step.id);
    requiredString(step.source, `${path}.source`, errors);
    requiredString(step.sourceGroup, `${path}.sourceGroup`, errors);
    requiredString(step.mode, `${path}.mode`, errors);
    if (!Number.isInteger(step.delayMs) || step.delayMs < 0) {
      errors.push(`${path}.delayMs must be a non-negative integer`);
    }

    if (validation) {
      requiredString(step.candidateId, `${path}.candidateId`, errors);
      requiredString(step.query, `${path}.query`, errors);
    } else if (!isHttpUrl(step.url)) {
      errors.push(`${path}.url must be an absolute http(s) URL`);
    }

    validateCanonicalSource(step, path, errors);
  }
}

export function sourceGroupFor(sourceId) {
  const canonical = canonicalSourceId(sourceId);
  return canonical ? SOURCE_GROUPS[canonical] || null : null;
}

export function validateDiscoveryPlan(value) {
  const errors = [];
  if (!isPlainObject(value)) return { ok: false, errors: ['discovery plan must be an object'] };

  if (value.schemaVersion !== DISCOVERY_SCHEMA_VERSION) {
    errors.push(`schemaVersion must equal ${DISCOVERY_SCHEMA_VERSION}`);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'seeds')) {
    errors.push('discovery plans must not contain seeds');
  }
  requiredString(value.planId, 'planId', errors);
  validateTargetMarket(value.targetMarket, errors);
  if (value.preset !== undefined) validateDiscoveryPreset(value.preset, errors);
  if (!isIsoTimestamp(value.createdAt)) errors.push('createdAt must be an ISO UTC timestamp');
  if (!isPlainObject(value.filters)) errors.push('filters must be an object');
  validateSteps(value.steps, { validation: false }, errors);

  return { ok: errors.length === 0, errors };
}

export function validateValidationPlan(value) {
  const errors = [];
  if (!isPlainObject(value)) return { ok: false, errors: ['validation plan must be an object'] };

  if (value.schemaVersion !== VALIDATION_SCHEMA_VERSION) {
    errors.push(`schemaVersion must equal ${VALIDATION_SCHEMA_VERSION}`);
  }
  requiredString(value.planId, 'planId', errors);
  requiredString(value.discoveryRunId, 'discoveryRunId', errors);
  validateTargetMarket(value.targetMarket, errors);
  if (!isIsoTimestamp(value.createdAt)) errors.push('createdAt must be an ISO UTC timestamp');

  const candidateIds = new Set();
  if (!Array.isArray(value.candidates) || value.candidates.length === 0) {
    errors.push('candidates must be a non-empty array');
  } else {
    value.candidates.forEach((candidate, index) => {
      const path = `candidates[${index}]`;
      if (!isPlainObject(candidate)) {
        errors.push(`${path} must be an object`);
        return;
      }
      requiredString(candidate.candidateId, `${path}.candidateId`, errors);
      if (candidateIds.has(candidate.candidateId)) errors.push(`${path}.candidateId must be unique`);
      candidateIds.add(candidate.candidateId);
      requiredString(candidate.theme, `${path}.theme`, errors);
      if (!CANDIDATE_LIFECYCLES.has(candidate.lifecycle)) {
        errors.push(`${path}.lifecycle is unsupported`);
      }
    });
  }

  validateSteps(value.steps, { validation: true }, errors);
  if (Array.isArray(value.steps)) {
    value.steps.forEach((step, index) => {
      if (isPlainObject(step) && !candidateIds.has(step.candidateId)) {
        errors.push(`steps[${index}].candidateId must reference a candidate`);
      }
    });
  }

  return { ok: errors.length === 0, errors };
}
