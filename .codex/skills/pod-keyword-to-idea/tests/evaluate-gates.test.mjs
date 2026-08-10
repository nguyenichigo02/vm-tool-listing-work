import { test } from 'node:test';
import assert from 'node:assert/strict';

import { evaluateIdea, validateScoreVector } from '../scripts/evaluate-gates.mjs';

const missing = () => ({
  state: 'missing', confidence: 'low', value: null, observationIds: [], reasons: [], caveats: [],
});
const supported = (ids = ['obs_1']) => ({
  state: 'supported', confidence: 'high', value: null, observationIds: ids, reasons: [], caveats: [],
});

function evidenceVector(overrides = {}) {
  return {
    searchLanguage: supported(['obs_google']),
    trendDirection: supported(['obs_trends']),
    discussionDepth: missing(),
    socialAttention: missing(),
    culturalVelocity: missing(),
    purchaseIntent: supported(['obs_etsy']),
    competitionPressure: supported(['obs_etsy']),
    podFit: supported([]),
    ...overrides,
  };
}

function idea(overrides = {}) {
  return {
    schemaVersion: 'pod-idea-card/v1',
    ideaId: 'idea_1',
    status: 'hypothesis',
    title: 'Nurse insider shirt',
    buyer: 'self-or-gift',
    wearerOrUser: 'nurse',
    audience: 'nurse',
    productTypes: ['shirt'],
    conceptType: 'identity-insider',
    creativeBrief: {
      hook: 'Original nurse insider phrase',
      visualDirection: 'Original badge',
      avoid: [],
    },
    evidence: {
      sourceTypes: ['etsy-marketplace', 'google-trends'],
      supportingKeywordIds: ['kw_1'],
      reasons: [],
      caveats: [],
      relevanceStatus: 'relevant',
    },
    evidenceVector: evidenceVector(),
    scores: {
      sourceDiversity: 3,
      recency: 4,
      purchaseIntent: 3,
      marketplaceEvidence: 4,
      trendSustainability: 3,
      buyerClarity: 4,
      productFit: 4,
      creativeDepth: 4,
      risk: 1,
    },
    gates: {},
    rejectionReasons: [],
    ...overrides,
  };
}

test('high-trend franchise idea is hard rejected', () => {
  const result = evaluateIdea(idea({
    title: 'Disney nurse princess shirt',
    scores: { ...idea().scores, trendSustainability: 5 },
  }));
  assert.equal(result.status, 'rejected');
  assert.equal(result.gates.ipRisk, 'fail');
  assert.match(result.rejectionReasons.join(' '), /IP/i);
});

test('Meta longevity cannot satisfy purchase-intent gate', () => {
  const result = evaluateIdea(idea({
    evidence: {
      sourceTypes: ['meta-ad-library', 'google-trends'],
      supportingKeywordIds: ['kw_1'],
      reasons: ['observed: ad ran for 40 days'],
      caveats: [],
      relevanceStatus: 'relevant',
    },
    evidenceVector: evidenceVector({ purchaseIntent: missing(), competitionPressure: missing() }),
    scores: { ...idea().scores, marketplaceEvidence: 0, purchaseIntent: 1 },
  }));
  assert.notEqual(result.status, 'research-qualified');
  assert.equal(result.gates.purchaseIntent, 'fail');
});

test('single-source TikTok trend stays review-only', () => {
  const result = evaluateIdea(idea({
    evidence: {
      sourceTypes: ['tiktok-trending-video'],
      supportingKeywordIds: ['kw_1'],
      reasons: [],
      caveats: [],
      relevanceStatus: 'relevant',
    },
    evidenceVector: evidenceVector({
      searchLanguage: missing(),
      trendDirection: missing(),
      socialAttention: supported(['obs_tiktok']),
      purchaseIntent: missing(),
      competitionPressure: missing(),
    }),
  }));
  assert.equal(result.status, 'hypothesis');
  assert.equal(result.gates.singleSourceTrend, 'review');
});

test('qualified idea requires marketplace plus independent evidence', () => {
  const result = evaluateIdea(idea());
  assert.equal(result.status, 'research-qualified');
  assert.ok(Object.values(result.gates).every((gate) => gate === 'pass'));
});

test('source names cannot qualify an idea when purchase evidence dimension is missing', () => {
  const result = evaluateIdea(idea({
    evidenceVector: evidenceVector({ purchaseIntent: missing(), competitionPressure: missing() }),
  }));
  assert.equal(result.status, 'rejected');
  assert.equal(result.gates.purchaseIntent, 'fail');
});

test('review relevance cannot become research-qualified automatically', () => {
  const result = evaluateIdea(idea({
    evidence: { ...idea().evidence, relevanceStatus: 'review' },
  }));
  assert.equal(result.status, 'hypothesis');
  assert.equal(result.gates.podRelevance, 'review');
});

test('unclear product is rejected even with Etsy and TikTok evidence', () => {
  const result = evaluateIdea(idea({
    productTypes: ['product-review-required'],
    evidenceVector: evidenceVector({ socialAttention: supported(['obs_tiktok']) }),
  }));
  assert.equal(result.status, 'rejected');
  assert.equal(result.gates.productFit, 'fail');
});

test('unknown-market X evidence cannot be the independent qualifier', () => {
  const result = evaluateIdea(idea({
    evidence: { ...idea().evidence, sourceTypes: ['etsy-marketplace', 'x'] },
    evidenceVector: evidenceVector({
      searchLanguage: missing(),
      trendDirection: missing(),
      culturalVelocity: { ...supported(['obs_x']), confidence: 'medium', caveats: ['x-region-not-visible'] },
    }),
  }));
  assert.equal(result.status, 'hypothesis');
});

test('score vector is rubric-bounded from 0 to 5', () => {
  assert.deepEqual(validateScoreVector(idea().scores), []);
  assert.match(validateScoreVector({ ...idea().scores, risk: 8 }).join(' '), /risk/);
});
