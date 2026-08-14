import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  sourceGroupFor,
  validateDiscoveryPlan,
  validateValidationPlan,
} from '../lib/discoveryContracts.js';
import { listSourceDefinitions } from '../lib/sourceRegistry.js';

const US_TARGET_MARKET = { geo: 'US', locale: 'en-US', currency: 'USD' };

function validDiscoveryPlan(overrides = {}) {
  return {
    schemaVersion: 'pod-discovery-plan/v1',
    planId: 'discovery_123',
    targetMarket: US_TARGET_MARKET,
    createdAt: '2026-08-09T13:00:00.000Z',
    filters: { include: ['pet'], exclude: ['politics'] },
    steps: [{
      id: 'daily_trends',
      source: 'google-trends',
      sourceGroup: 'search-trend',
      mode: 'daily',
      url: 'https://trends.google.com/trending?geo=US',
      delayMs: 5000,
    }],
    ...overrides,
  };
}

function validValidationPlan(overrides = {}) {
  return {
    schemaVersion: 'pod-validation-plan/v1',
    planId: 'validation_123',
    discoveryRunId: 'discovery-run-123',
    targetMarket: US_TARGET_MARKET,
    createdAt: '2026-08-09T13:00:00.000Z',
    candidates: [{ candidateId: 'cand_1', theme: 'run club', lifecycle: 'rising' }],
    steps: [{
      id: 'step_1',
      candidateId: 'cand_1',
      source: 'etsy-marketplace',
      sourceGroup: 'marketplace',
      query: 'run club shirt',
      mode: 'search',
      delayMs: 4000,
    }],
    ...overrides,
  };
}

test('maps canonical sources and aliases to semantic independent groups', () => {
  assert.equal(sourceGroupFor('google-trends'), 'search-trend');
  assert.equal(sourceGroupFor('google-autocomplete'), 'search-language');
  assert.equal(sourceGroupFor('etsy-marketplace'), 'marketplace');
  assert.equal(sourceGroupFor('tiktok'), 'social-video');
  assert.equal(sourceGroupFor('googleAuto'), 'search-language');
  assert.equal(sourceGroupFor('instagram'), null);
});

test('lists source definitions with their semantic source group without changing canonical IDs', () => {
  const definitions = listSourceDefinitions();

  assert.equal(definitions.find((definition) => definition.id === 'google-trends').sourceGroup, 'search-trend');
  assert.equal(definitions.find((definition) => definition.id === 'etsy-autocomplete').sourceGroup, 'marketplace');
  assert.equal(definitions.find((definition) => definition.id === 'instagram').sourceGroup, null);
});

test('rejects seed-dependent, malformed, non-US, and duplicate-step discovery plans', () => {
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan()).ok, true);
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ seeds: ['nurse'] })).ok, false);
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ schemaVersion: 'unknown' })).ok, false);
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ targetMarket: { geo: 'CA', locale: 'en-CA', currency: 'CAD' } })).ok, false);
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ steps: [] })).ok, false);
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ steps: [
    validDiscoveryPlan().steps[0],
    { ...validDiscoveryPlan().steps[0] },
  ] })).ok, false);
});

test('validates the broad niche preset contract when present', () => {
  const preset = {
    id: 'us-broad-niche', version: '1', label: 'US Broad Niche Discovery',
    coverageBuckets: ['profession-workplace', 'hobby-outdoor'],
  };
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ preset })).ok, true);
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ preset: { ...preset, id: 'nurse-only' } })).ok, false);
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ preset: { ...preset, coverageBuckets: [] } })).ok, false);
});

test('rejects nonexistent UTC calendar dates in discovery and validation plans', () => {
  const nonexistentDate = '2026-02-30T13:00:00.000Z';

  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ createdAt: '2026-02-28T13:00:00Z' })).ok, true);
  assert.equal(validateValidationPlan(validValidationPlan({ createdAt: '2026-02-28T13:00:00Z' })).ok, true);
  assert.equal(validateDiscoveryPlan(validDiscoveryPlan({ createdAt: nonexistentDate })).ok, false);
  assert.equal(validateValidationPlan(validValidationPlan({ createdAt: nonexistentDate })).ok, false);
});

test('rejects malformed validation plans before Edge executes candidate-specific work', () => {
  assert.equal(validateValidationPlan(validValidationPlan()).ok, true);
  assert.equal(validateValidationPlan({ schemaVersion: 'pod-validation-plan/v1', candidates: [] }).ok, false);
  assert.equal(validateValidationPlan(validValidationPlan({ schemaVersion: 'unknown' })).ok, false);
  assert.equal(validateValidationPlan(validValidationPlan({ targetMarket: { geo: 'GB', locale: 'en-GB', currency: 'GBP' } })).ok, false);
  assert.equal(validateValidationPlan(validValidationPlan({ steps: [] })).ok, false);
  assert.equal(validateValidationPlan(validValidationPlan({ steps: [
    validValidationPlan().steps[0],
    { ...validValidationPlan().steps[0] },
  ] })).ok, false);
  assert.equal(validateValidationPlan(validValidationPlan({
    steps: [{ id: 'step_1', sourceGroup: 'marketplace', delayMs: 4000 }],
  })).ok, false);
});
