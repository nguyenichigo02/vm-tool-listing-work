import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  validateDesignOpportunity,
  validateDiscoveryCandidate,
  validateDiscoveryHeader,
  validateDiscoveryObservation,
  validatePromptPack,
  validateValidationPlan,
} from '../scripts/discovery-contracts.mjs';
import { parseInputText } from '../scripts/validate-input.mjs';

const targetMarket = { geo: 'US', locale: 'en-US', currency: 'USD' };

function candidate(overrides = {}) {
  return {
    schemaVersion: 'pod-discovery-candidate/v1', candidateId: 'cand_run_club', theme: 'run club identity', rawPhrases: ['run club'],
    observationIds: ['obs_1'], sourceGroups: ['community', 'marketplace'], usConfidence: 'explicit', lifecycle: 'durable',
    facets: { audience: 'run club members', buyer: 'self', wearerOrUser: 'runner', occasion: 'group run', emotion: 'belonging', product: 'graphic tee', personalization: null },
    podTranslation: { productType: 'POD apparel tee', buyerUseMoment: 'wear to group run', printability: 'screen-print friendly' },
    ipDecision: 'clear-for-ideation', ipReasons: [], qualificationReasons: ['two independent source groups', 'clear wearer and use moment'], caveats: [],
    ...overrides,
  };
}

test('rejects a candidate without provenance or IP decision', () => {
  const result = validateDiscoveryCandidate({ schemaVersion: 'pod-discovery-candidate/v1', candidateId: 'cand_1' });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /observationIds|ipDecision/);
});

test('accepts a complete candidate with US confidence and POD translation', () => {
  assert.equal(validateDiscoveryCandidate(candidate()).ok, true);
});

test('validates discovery header and canonical observation boundaries', () => {
  assert.equal(validateDiscoveryHeader({
    schemaVersion: 'pod-discovery-run/v1', recordType: 'run-header', mode: 'discovery', runId: 'run_1', discoveryRunId: 'run_1', extensionVersion: '0.3.0', planId: 'plan_1', status: 'completed', targetMarket, startedAt: '2026-08-09T00:00:00.000Z', endedAt: null, cursor: 1, observationCount: 1, sourceRuns: [], warnings: [],
  }).ok, true);
  assert.equal(validateDiscoveryObservation({
    schemaVersion: 'pod-observation/v1', observationId: 'obs_1', source: 'reddit', sourceGroup: 'community', sourceType: 'community', keywordRaw: 'run club', keywordNormalized: 'run club', query: null, sourceUrl: 'https://www.reddit.com/r/running/', capturedAt: '2026-08-09T00:00:00.000Z', locale: 'en-US', geo: 'US', geoConfidence: 'page', metrics: {}, rawEvidence: {}, warnings: [], mode: 'discovery',
  }).ok, true);
});

test('requires exactly five approved routes and clear IP for design opportunities', () => {
  const baseRoute = (type, index) => ({ type, compositionMechanic: `mechanic-${index}`, premise: 'original premise', hierarchy: 'headline then symbol', typography: 'bold sans', assetDirection: 'original asset', garmentPlacement: 'left chest', printConstraints: 'two inks', thumbnailCheck: 'readable at thumbnail' });
  const opportunity = {
    schemaVersion: 'pod-design-opportunity/v1', opportunityId: 'opp_1', candidateId: 'cand_1', lifecycle: 'rising', premise: 'original run identity', buyer: 'runner', wearerOrUser: 'runner', useMoment: 'group run', observationIds: ['obs_1'], ipDecision: 'clear-for-ideation', qualificationReasons: ['evidence'], caveats: [], routes: ['typography-first', 'badge-emblem', 'original-mascot', 'visual-metaphor', 'personalization-experimental'].map(baseRoute), lightDarkTokens: { light: { inkPrimary: '#111' }, dark: { inkPrimary: '#fff' } },
  };
  assert.equal(validateDesignOpportunity(opportunity).ok, true);
  assert.equal(validateDesignOpportunity({ ...opportunity, routes: opportunity.routes.slice(0, 4) }).ok, false);
});

test('validates prompt pack model adapters', () => {
  const result = validatePromptPack({ schemaVersion: 'pod-prompt-pack/v1', opportunityId: 'opp_1', canonical: {}, adapters: { 'chatgpt-image': {}, ideogram: {}, midjourney: {} }, light: {}, dark: {} });
  assert.equal(result.ok, true);
});

test('parseInputText recognizes discovery header plus observation records', () => {
  const header = { schemaVersion: 'pod-discovery-run/v1', recordType: 'run-header', mode: 'discovery', runId: 'run_1', discoveryRunId: 'run_1', extensionVersion: '0.3.0', planId: 'plan_1', status: 'completed', targetMarket, startedAt: '2026-08-09T00:00:00.000Z', endedAt: null, cursor: 1, observationCount: 1, sourceRuns: [], warnings: [] };
  const observation = { schemaVersion: 'pod-observation/v1', observationId: 'obs_1', source: 'reddit', sourceGroup: 'community', sourceType: 'community', sourceUrl: 'https://www.reddit.com/r/running/', capturedAt: '2026-08-09T00:00:00.000Z', geoConfidence: 'page', metrics: {}, rawEvidence: {}, warnings: [], mode: 'discovery' };
  const parsed = parseInputText(`${JSON.stringify(header)}\n${JSON.stringify(observation)}\n`, 'discovery.ndjson');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.headers.discovery.runId, 'run_1');
  assert.equal(parsed.records[0].observationId, 'obs_1');
});

test('validation-plan shape keeps candidate identity and US target market', () => {
  const valid = { schemaVersion: 'pod-validation-plan/v1', planId: 'validation_1', discoveryRunId: 'run_1', targetMarket, createdAt: '2026-08-09T00:00:00.000Z', candidates: [{ candidateId: 'cand_1', theme: 'run club', lifecycle: 'rising' }], steps: [{ id: 'step_1', candidateId: 'cand_1', source: 'etsy-marketplace', sourceGroup: 'marketplace', query: 'run club shirt', mode: 'search', delayMs: 4000 }] };
  assert.equal(validateValidationPlan(valid).ok, true);
  assert.equal(validateValidationPlan({ ...valid, targetMarket: { geo: 'CA', locale: 'en-CA', currency: 'CAD' } }).ok, false);
});
