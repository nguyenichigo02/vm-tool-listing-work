import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { writeDiscoveryArtifacts } from '../scripts/write-run-artifacts.mjs';

test('writes the reconciled discovery artifact set', async () => {
  const outputRoot = await mkdtemp(join(tmpdir(), 'pod-discovery-'));
  const candidates = ['selected', 'watch', 'reject', 'review'].map((id) => ({ candidateId: id, theme: id }));
  const result = await writeDiscoveryArtifacts({ outputRoot, runId: 'run_discovery', inputManifest: { sha256: 'abc' }, rawObservations: [{ observationId: 'obs_1' }], discoveryInbox: candidates, selected: [candidates[0]], ipWatchlist: [candidates[1]], rejected: [candidates[2]], needsReview: [candidates[3]], designOpportunities: [{ opportunityId: 'opp_1', lifecycle: 'rising', buyer: 'self', wearerOrUser: 'runner', useMoment: 'run', premise: 'original', observationIds: ['obs_1'], routes: [], caveats: [] }], promptPack: [{ opportunityId: 'opp_1' }], generatedAt: '2026-08-09T00:00:00.000Z' });
  assert.deepEqual((await readdir(result.runDir)).sort(), ['design-briefs.md', 'design-opportunities.jsonl', 'discovery-inbox.jsonl', 'ip-watchlist.jsonl', 'prompt-pack.json', 'raw-observations.jsonl', 'rejected-candidates.jsonl', 'run-summary.json']);
  const summary = JSON.parse(await readFile(join(result.runDir, 'run-summary.json'), 'utf8'));
  assert.deepEqual(summary.counts, { rawObservations: 1, discoveryCandidates: 4, selected: 1, ipWatchlist: 1, rejected: 1, needsReview: 1, promptPacks: 1 });
  assert.deepEqual(summary.nicheDecisions, { unknown: 4 });
  assert.deepEqual(summary.nicheFamilies, { unknown: 4 });
});

test('fails closed when terminal candidate buckets overlap or omit a raw candidate', async () => {
  const outputRoot = await mkdtemp(join(tmpdir(), 'pod-discovery-'));
  await assert.rejects(() => writeDiscoveryArtifacts({ outputRoot, runId: 'run_bad', discoveryInbox: [{ candidateId: 'a' }], selected: [{ candidateId: 'a' }], ipWatchlist: [{ candidateId: 'a' }], rejected: [], needsReview: [] }), /reconcile|overlap/);
});

test('reports broad niche coverage gaps instead of pretending every family was found', async () => {
  const outputRoot = await mkdtemp(join(tmpdir(), 'pod-discovery-'));
  const teacher = { candidateId: 'teacher', nicheDefinition: { family: 'profession-workplace' } };
  const result = await writeDiscoveryArtifacts({
    outputRoot,
    runId: 'run_coverage',
    inputManifest: {
      preset: {
        coverageBuckets: ['profession-workplace', 'hobby-outdoor', 'pet-owner'],
      },
    },
    discoveryInbox: [teacher],
    selected: [],
    ipWatchlist: [],
    rejected: [teacher],
    needsReview: [],
  });

  assert.deepEqual(result.summary.nicheCoverage.observedFamilies, ['profession-workplace']);
  assert.deepEqual(result.summary.nicheCoverage.missingFamilies, ['hobby-outdoor', 'pet-owner']);
  assert.equal(result.summary.nicheCoverage.complete, false);
});
