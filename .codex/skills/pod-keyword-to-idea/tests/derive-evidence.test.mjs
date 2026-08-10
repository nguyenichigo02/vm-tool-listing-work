import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  comparableSnapshots,
  deriveEvidenceVector,
} from '../scripts/derive-evidence.mjs';

function observation(overrides = {}) {
  return {
    observationId: 'obs_1',
    source: 'google-autocomplete',
    evidenceClass: 'search-language',
    query: 'nurse',
    sourceUrl: 'https://example.com/source',
    capturedAt: '2026-08-09T00:00:00.000Z',
    geo: 'US',
    geoConfidence: 'explicit',
    metrics: {},
    rawLabels: {},
    warnings: [],
    ...overrides,
  };
}

function vectorFor(observations, facets = {}) {
  const signal = {
    keywordId: 'kw_1',
    keyword: 'nurse shirt',
    evidenceObservations: observations,
  };
  return deriveEvidenceVector({
    memberKeywordIds: ['kw_1'],
    facets: {
      audience: 'nurse',
      buyer: 'self-or-gift',
      product: 'shirt',
      occasion: null,
      ...facets,
    },
  }, new Map([['kw_1', signal]]));
}

test('Google suggestion rank supports search language but is not search volume', () => {
  const vector = vectorFor([observation({ metrics: { rank: 1 } })]);
  assert.equal(vector.searchLanguage.state, 'supported');
  assert.equal(vector.searchLanguage.value, null);
  assert.ok(vector.searchLanguage.caveats.includes('suggestion-rank-is-not-search-volume'));
  assert.equal(vector.purchaseIntent.state, 'missing');
});

test('Etsy lower-bound competition stays caveated and supports purchase intent', () => {
  const vector = vectorFor([observation({
    source: 'etsy-marketplace',
    evidenceClass: 'marketplace',
    metrics: { listings: 1000, isLowerBound: true },
    rawLabels: { listingCount: '1,000+ items' },
  })]);
  assert.equal(vector.purchaseIntent.state, 'supported');
  assert.equal(vector.competitionPressure.value, 1000);
  assert.ok(vector.competitionPressure.caveats.includes('competition-value-is-lower-bound'));
});

test('Reddit comments support discussion only', () => {
  const vector = vectorFor([observation({
    source: 'reddit',
    evidenceClass: 'community-language',
    metrics: { commentCount: 42, engagement: 100 },
  })]);
  assert.equal(vector.discussionDepth.state, 'supported');
  assert.equal(vector.discussionDepth.value, 42);
  assert.equal(vector.purchaseIntent.state, 'missing');
});

test('TikTok and X remain separate attention dimensions', () => {
  const vector = vectorFor([
    observation({
      observationId: 'obs_tiktok', source: 'tiktok', evidenceClass: 'social-attention', metrics: { views: 100000 },
    }),
    observation({
      observationId: 'obs_x', source: 'x', evidenceClass: 'cultural-velocity', metrics: { displayedVolume: 5000, rank: 2 },
    }),
  ]);
  assert.equal(vector.socialAttention.value, 100000);
  assert.equal(vector.culturalVelocity.value, 5000);
  assert.equal(vector.purchaseIntent.state, 'missing');
});

test('a single snapshot has insufficient history for momentum', () => {
  const vector = vectorFor([observation({
    source: 'reddit', evidenceClass: 'community-language', metrics: { commentCount: 42 },
  })]);
  assert.ok(vector.discussionDepth.caveats.includes('insufficient-history'));
});

test('snapshot comparison requires matching source, query, geo, and metric semantics', () => {
  const first = observation({ capturedAt: '2026-08-01T00:00:00.000Z', metrics: { commentCount: 10 } });
  const second = observation({ capturedAt: '2026-08-08T00:00:00.000Z', metrics: { commentCount: 20 } });
  assert.equal(comparableSnapshots(first, second), true);
  assert.equal(comparableSnapshots(first, { ...second, geo: 'VN' }), false);
  assert.equal(comparableSnapshots(first, { ...second, query: 'teacher' }), false);
  assert.equal(comparableSnapshots(first, { ...second, metrics: { views: 20 } }), false);
});
