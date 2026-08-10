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
