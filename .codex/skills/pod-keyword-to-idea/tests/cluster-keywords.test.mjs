import { test } from 'node:test';
import assert from 'node:assert/strict';

import { classifyFacets, clusterKeywords } from '../scripts/cluster-keywords.mjs';

function signal(keywordId, keyword, sources = ['etsy-autocomplete']) {
  return {
    keywordId,
    keyword,
    aliases: [keyword],
    sourceSummary: { sources },
    provenance: sources.map((source, index) => ({
      observationId: `${keywordId}_${index}`,
      source,
    })),
  };
}

test('broad, humor, and graduation intent remain separate but related', () => {
  const clusters = clusterKeywords([
    signal('kw_1', 'nurse shirt'),
    signal('kw_2', 'funny nurse shirt'),
    signal('kw_3', 'nurse graduation gift'),
  ]);

  assert.equal(clusters.length, 3);
  assert.equal(new Set(clusters.map((cluster) => cluster.facets.audience)).size, 1);
  assert.ok(clusters.some((cluster) => cluster.facets.emotion === 'humor'));
  assert.ok(clusters.some((cluster) => cluster.facets.occasion === 'graduation'));
  assert.ok(clusters.every((cluster) => cluster.clusterReason));
});

test('personalization and memorial sensitivity survive classification', () => {
  const facets = classifyFacets('custom dog memorial shirt');
  assert.equal(facets.personalization, true);
  assert.equal(facets.occasion, 'memorial');
  assert.equal(facets.sensitivity, 'grief-memorial');
  assert.equal(facets.product, 'shirt');
});

test('suspicious slogan and provenance summary are retained for review', () => {
  const [cluster] = clusterKeywords([
    signal('kw_mama', 'mama bear', ['etsy-autocomplete', 'tiktok']),
  ]);
  assert.equal(cluster.reviewFlags.includes('ip-phrase-review'), true);
  assert.deepEqual(cluster.memberKeywordIds, ['kw_mama']);
  assert.deepEqual(cluster.provenanceSummary.sources, ['etsy-autocomplete', 'tiktok']);
});

test('clustering is deterministic regardless of input order', () => {
  const inputs = [
    signal('kw_b', 'funny nurse shirt'),
    signal('kw_a', 'nurse shirt'),
  ];
  assert.deepEqual(clusterKeywords(inputs), clusterKeywords([...inputs].reverse()));
});

test('filters irrelevant intent and quarantines named IP before grouping', () => {
  const clusters = clusterKeywords([
    signal('kw_safe', 'nurse shirt'),
    signal('kw_salary', 'nurse salary'),
    signal('kw_jobs', 'nurse jobs near me'),
    signal('kw_barbie', 'nurse barbie shirt'),
    signal('kw_pokemon', 'nurse joy pokemon'),
  ]);
  const clusterOf = (keyword) => clusters.find((cluster) => cluster.memberKeywords.includes(keyword));

  assert.ok(clusterOf('nurse shirt'));
  assert.equal(clusterOf('nurse salary'), undefined);
  assert.equal(clusterOf('nurse jobs near me'), undefined);
  assert.equal(clusterOf('nurse barbie shirt').quarantined, true);
  assert.equal(clusterOf('nurse joy pokemon').quarantined, true);
  assert.notEqual(clusterOf('nurse shirt').clusterId, clusterOf('nurse barbie shirt').clusterId);
});

test('never creates an oversized catch-all cluster', () => {
  const inputs = Array.from({ length: 45 }, (_, index) =>
    signal(`kw_${index}`, `nurse shirt design ${index + 1}`));
  const clusters = clusterKeywords(inputs, { maxClusterSize: 40 });

  assert.ok(clusters.every((cluster) => cluster.memberKeywordIds.length <= 40));
  assert.equal(clusters.flatMap((cluster) => cluster.memberKeywordIds).length, 45);
});
