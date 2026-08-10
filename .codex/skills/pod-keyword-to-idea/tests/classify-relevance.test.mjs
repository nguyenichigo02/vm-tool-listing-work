import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  attachRelevanceDecisions,
  classifyPodRelevance,
} from '../scripts/classify-relevance.mjs';

function signal(keyword, overrides = {}) {
  return {
    keyword,
    aliases: [keyword],
    sourceSummary: { sources: ['google-autocomplete'] },
    evidenceObservations: [],
    platformSignals: {},
    ...overrides,
  };
}

const cases = [
  ['funny nurse shirt', 'relevant'],
  ['personalized pediatric nurse sweatshirt', 'relevant'],
  ['nurse salary', 'irrelevant'],
  ['nurse jobs near me', 'irrelevant'],
  ['nurse login', 'irrelevant'],
  ['nurse', 'review'],
  ['nurse barbie shirt', 'review'],
  ['nurse joy pokemon', 'review'],
];

for (const [keyword, expected] of cases) {
  test(`classifies ${keyword} as ${expected}`, () => {
    const result = classifyPodRelevance(signal(keyword));
    assert.equal(result.status, expected);
    assert.ok(result.reasons.length > 0);
  });
}

test('marketplace evidence supports relevance but does not override named IP review', () => {
  const marketplaceObservation = {
    observationId: 'obs_etsy',
    source: 'etsy-marketplace',
    evidenceClass: 'marketplace',
    metrics: { listings: 200 },
  };
  const safe = classifyPodRelevance(signal('nurse gift', {
    sourceSummary: { sources: ['etsy-marketplace'] },
    evidenceObservations: [marketplaceObservation],
  }));
  const risky = classifyPodRelevance(signal('barbie nurse gift', {
    sourceSummary: { sources: ['etsy-marketplace'] },
    evidenceObservations: [marketplaceObservation],
  }));

  assert.equal(safe.status, 'relevant');
  assert.equal(risky.status, 'review');
  assert.ok(risky.negativeSignals.includes('named-ip-term'));
});

test('returns explainable positive and negative signals', () => {
  const result = classifyPodRelevance(signal('funny nurse shirt gift'));
  assert.ok(result.positiveSignals.includes('pod-product'));
  assert.ok(result.positiveSignals.includes('gift-intent'));
  assert.deepEqual(result.negativeSignals, []);
  assert.equal(result.confidence, 'high');
});

test('attaches relevance decisions while preserving every normalized record', () => {
  const records = attachRelevanceDecisions([
    { keywordId: 'kw_1', ...signal('nurse salary') },
    { keywordId: 'kw_2', ...signal('nurse shirt') },
  ]);

  assert.equal(records.length, 2);
  assert.equal(records[0].relevance.status, 'irrelevant');
  assert.equal(records[1].relevance.status, 'relevant');
});
