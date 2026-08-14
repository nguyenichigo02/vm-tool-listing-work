import assert from 'node:assert/strict';
import { test } from 'node:test';

import { selectBalancedOpportunities } from '../scripts/select-opportunities.mjs';

const base = (overrides = {}) => ({
  candidateId: 'cand_default', lifecycle: 'rising', expiresAt: '2026-08-12T00:00:00.000Z', ipDecision: 'clear-for-ideation', usConfidence: 'explicit', sourceGroups: ['marketplace', 'community'], facets: { buyer: 'self', wearerOrUser: 'runner', product: 'graphic tee', occasion: 'group run' }, podTranslation: { productType: 'POD apparel tee', buyerUseMoment: 'group run', printability: 'screen-print friendly' }, creativeDepth: true, observationIds: ['obs_1'], evidenceCompleteness: { sourceGroupCount: 2, observationCount: 2 }, ...overrides,
});

test('returns fewer than 20 rather than padding rejected ideas', () => {
  const result = selectBalancedOpportunities(Array.from({ length: 7 }, (_, index) => base({ candidateId: `cand_${index}`, lifecycle: index < 2 ? 'flash' : 'rising' })));
  assert.equal(result.selected.length, 7);
  assert.equal(result.deviation.unfilled, 13);
});

test('keeps IP Watchlist outside the selected quota', () => {
  const result = selectBalancedOpportunities([...Array.from({ length: 2 }, (_, index) => base({ candidateId: `safe_${index}` })), base({ candidateId: 'risky', ipDecision: 'watchlist' })]);
  assert.equal(result.selected.some((item) => item.candidateId === 'risky'), false);
  assert.equal(result.ipWatchlist.length, 1);
});

test('social-only evidence stays review/rejected rather than qualified', () => {
  const result = selectBalancedOpportunities([base({ sourceGroups: ['social-video'], evidenceCompleteness: { sourceGroupCount: 1, observationCount: 1 } })]);
  assert.equal(result.selected.length, 0);
  assert.equal(result.needsReview.length + result.rejected.length, 1);
});

test('a scored niche still on hold cannot enter the design quota', () => {
  const result = selectBalancedOpportunities([base({ nicheDecision: 'hold', nicheDecisionReasons: ['buyer evidence is incomplete'] })]);
  assert.equal(result.selected.length, 0);
  assert.equal(result.needsReview.length, 1);
  assert.match(result.needsReview[0].opportunityGate.reasons.join(' '), /niche decision/i);
});
