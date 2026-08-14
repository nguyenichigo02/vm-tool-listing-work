import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildDiscoveryInbox } from '../scripts/build-discovery-inbox.mjs';

const base = (overrides = {}) => ({
  schemaVersion: 'pod-observation/v1', observationId: 'obs_1', source: 'reddit', sourceGroup: 'community', sourceType: 'community', keywordRaw: 'teacher shirt', query: null, sourceUrl: 'https://www.reddit.com/r/teachers/', capturedAt: '2026-08-09T00:00:00.000Z', locale: 'en-US', geo: 'US', geoConfidence: 'page', metrics: {}, rawEvidence: {}, warnings: [], mode: 'discovery', ...overrides,
});

test('deduplicates aliases but does not merge different buyer or occasion intent', () => {
  const inbox = buildDiscoveryInbox([
    base({ observationId: 'teacher-1', keywordRaw: '#Teacher Shirt', rawEvidence: { title: 'teacher shirt graduation' } }),
    base({ observationId: 'teacher-2', keywordRaw: 'teacher shirt', rawEvidence: { title: 'teacher shirt birthday' } }),
  ], { filters: {} });
  const teacher = inbox.filter((candidate) => candidate.theme.includes('teacher'));
  assert.equal(teacher.length, 2);
  assert.notEqual(teacher[0].facets.occasion, teacher[1].facets.occasion);
});

test('counts multiple TikTok URLs as one independent source group', () => {
  const [candidate] = buildDiscoveryInbox([
    base({ observationId: 'tt-1', source: 'tiktok', sourceGroup: 'social-video', sourceUrl: 'https://ads.tiktok.com/a', keywordRaw: 'run club' }),
    base({ observationId: 'tt-2', source: 'tiktok', sourceGroup: 'social-video', sourceUrl: 'https://ads.tiktok.com/b', keywordRaw: 'run club' }),
  ], { filters: {} });
  assert.deepEqual(candidate.sourceGroups, ['social-video']);
});

test('filters remain ranking annotations and named IP stays isolated', () => {
  const [candidate] = buildDiscoveryInbox([base({ observationId: 'ip-1', keywordRaw: 'Taylor Swift shirt' })], { filters: { include: ['swift'], exclude: ['politics'] } });
  assert.equal(candidate.ipDecision, 'watchlist');
  assert.deepEqual(candidate.filterMatches, ['swift']);
  assert.ok(Array.isArray(candidate.filterExclusions));
});

test('classifies broad US niche families instead of anchoring on nurse', () => {
  const inbox = buildDiscoveryInbox([
    base({ observationId: 'teacher', keywordRaw: 'teacher team shirt' }),
    base({ observationId: 'hiking', source: 'google-trends', sourceGroup: 'search-trend', keywordRaw: 'hiking club tee' }),
    base({ observationId: 'dog', keywordRaw: 'senior dog mom shirt' }),
    base({ observationId: 'texas', keywordRaw: 'Texas hometown shirt' }),
  ], { filters: {} });
  const byTheme = new Map(inbox.map((candidate) => [candidate.theme, candidate]));

  assert.equal(byTheme.get('teacher team shirt').nicheDefinition.family, 'profession-workplace');
  assert.equal(byTheme.get('hiking club tee').nicheDefinition.family, 'hobby-outdoor');
  assert.equal(byTheme.get('senior dog mom shirt').nicheDefinition.family, 'pet-owner');
  assert.equal(byTheme.get('texas hometown shirt').nicheDefinition.family, 'regional-local');
  assert.equal(byTheme.get('hiking club tee').nicheDecision, 'validate');
});

test('emits an honest eight-axis niche scorecard and quarantines named IP', () => {
  const [candidate] = buildDiscoveryInbox([
    base({ observationId: 'ip-score', keywordRaw: 'Taylor Swift nurse shirt' }),
  ], { filters: {} });
  assert.deepEqual(Object.keys(candidate.nicheScorecard).sort(), [
    'buyerClarity', 'competitionGap', 'designability', 'durability',
    'economicsEvidence', 'ipSafety', 'purchaseIntent', 'subnicheDepth',
  ]);
  assert.deepEqual(candidate.nicheScorecard.economicsEvidence, {
    score: 0, evidenceStatus: 'missing', reasons: ['no unit economics evidence was captured'],
  });
  assert.equal(candidate.nicheScorecard.ipSafety.score, 0);
  assert.equal(candidate.nicheDecision, 'quarantine');
});

test('quarantines AEW entities and holds unverified X hashtags for review', () => {
  const inbox = buildDiscoveryInbox([
    base({ observationId: 'aew', source: 'x', sourceGroup: 'cultural-velocity', keywordRaw: '#AEWDynamite' }),
    base({ observationId: 'unknown-hash', source: 'x', sourceGroup: 'cultural-velocity', keywordRaw: '#JarvixOS' }),
  ], { filters: {} });
  const byTheme = new Map(inbox.map((candidate) => [candidate.theme, candidate]));

  assert.equal(byTheme.get('aewdynamite').ipDecision, 'watchlist');
  assert.equal(byTheme.get('aewdynamite').nicheDecision, 'quarantine');
  assert.equal(byTheme.get('jarvixos').ipDecision, 'review');
  assert.equal(byTheme.get('jarvixos').nicheDecision, 'hold');
});

test('drops punctuation-only legacy observations from the discovery inbox', () => {
  const inbox = buildDiscoveryInbox([
    base({ observationId: 'separator', source: 'x', sourceGroup: 'cultural-velocity', keywordRaw: '·' }),
  ], { filters: {} });
  assert.deepEqual(inbox, []);
});
