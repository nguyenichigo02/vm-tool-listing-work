import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeRunArtifacts } from '../scripts/write-run-artifacts.mjs';

function idea(ideaId, status, reason = null) {
  return {
    ideaId,
    status,
    title: `Title ${ideaId}`,
    audience: 'nurse',
    buyer: 'self-or-gift',
    wearerOrUser: 'nurse',
    productTypes: ['shirt'],
    evidence: { sourceTypes: ['etsy-marketplace', 'google-trends'], caveats: [] },
    rejectionReasons: reason ? [reason] : [],
  };
}

test('writer creates all seven artifacts atomically with reconciled counts', async () => {
  const outputRoot = await mkdtemp(join(tmpdir(), 'pod-run-'));
  const result = await writeRunArtifacts({
    outputRoot,
    runId: 'run_fixture',
    inputManifest: { sha256: 'abc', recordCount: 2 },
    normalizedKeywords: [{ keywordId: 'kw_1' }, { keywordId: 'kw_2' }],
    clusters: [{ clusterId: 'cluster_1', memberKeywordIds: ['kw_1', 'kw_2'] }],
    ideas: [
      idea('idea_a', 'research-qualified'),
      idea('idea_b', 'hypothesis'),
      idea('idea_c', 'rejected', 'IP hard gate'),
    ],
    generatedAt: '2026-07-31T03:00:00.000Z',
    skillVersion: '1.0.0',
  });

  const files = (await readdir(result.runDir)).sort();
  assert.deepEqual(files, [
    'clusters.jsonl',
    'idea-candidates.jsonl',
    'idea-rejected.jsonl',
    'idea-shortlist.md',
    'input-manifest.json',
    'normalized-keywords.jsonl',
    'run-manifest.json',
  ]);

  const manifest = JSON.parse(await readFile(join(result.runDir, 'run-manifest.json'), 'utf8'));
  assert.equal(manifest.counts.shortlisted + manifest.counts.candidateOnly + manifest.counts.rejected, 3);
  assert.equal(manifest.counts.generated, 3);
  assert.equal(manifest.rejectedReasons['IP hard gate'], 1);

  const report = await readFile(join(result.runDir, 'idea-shortlist.md'), 'utf8');
  assert.match(report, /Data coverage/);
  assert.match(report, /IP hard gate/);
  assert.match(report, /validation/i);
});

test('same deterministic fixture preserves IDs and counts across runs', async () => {
  const outputRoot = await mkdtemp(join(tmpdir(), 'pod-run-'));
  const base = {
    outputRoot,
    inputManifest: { sha256: 'abc', recordCount: 1 },
    normalizedKeywords: [{ keywordId: 'kw_1' }],
    clusters: [{ clusterId: 'cluster_1', memberKeywordIds: ['kw_1'] }],
    ideas: [idea('idea_a', 'hypothesis')],
    generatedAt: '2026-07-31T03:00:00.000Z',
    skillVersion: '1.0.0',
  };
  const first = await writeRunArtifacts({ ...base, runId: 'run_one' });
  const second = await writeRunArtifacts({ ...base, runId: 'run_two' });
  const one = JSON.parse(await readFile(join(first.runDir, 'run-manifest.json'), 'utf8'));
  const two = JSON.parse(await readFile(join(second.runDir, 'run-manifest.json'), 'utf8'));
  assert.deepEqual(one.counts, two.counts);
  assert.equal(one.ideaIds[0], two.ideaIds[0]);
});

test('manifest and report expose source gates, relevance, quarantine, split, and evidence coverage', async () => {
  const outputRoot = await mkdtemp(join(tmpdir(), 'pod-run-'));
  const qualified = idea('idea_qualified', 'research-qualified');
  qualified.evidenceVector = {
    purchaseIntent: { status: 'supported', observationIds: ['obs_etsy'] },
    socialAttention: { status: 'missing', observationIds: [] },
  };
  const result = await writeRunArtifacts({
    outputRoot,
    runId: 'run_coverage',
    inputManifest: {
      sha256: 'coverage',
      relevanceCounts: { relevant: 2, review: 1, irrelevant: 3 },
      runHeaders: [{ sourceRuns: [
        { source: 'etsy-marketplace', status: 'success', observationCount: 2 },
        { source: 'reddit', status: 'blocked', observationCount: 0 },
      ] }],
    },
    normalizedKeywords: [
      { keywordId: 'kw_1', relevance: { status: 'relevant' } },
      { keywordId: 'kw_2', relevance: { status: 'review' } },
    ],
    clusters: [
      { clusterId: 'safe', memberKeywordIds: ['kw_1'], quarantined: false, splitReasons: ['max-size'] },
      { clusterId: 'ip', memberKeywordIds: ['kw_2'], quarantined: true, splitReasons: [] },
    ],
    ideas: [qualified, idea('idea_rejected', 'rejected', 'unclear product')],
    generatedAt: '2026-08-09T03:00:00.000Z',
    skillVersion: '2.0.0',
  });

  const manifest = JSON.parse(await readFile(join(result.runDir, 'run-manifest.json'), 'utf8'));
  assert.equal(manifest.sourceCoverage.reddit.status, 'blocked');
  assert.equal(manifest.relevanceCounts.irrelevant, 3);
  assert.deepEqual(manifest.clusterStats, { quarantined: 1, split: 1 });
  assert.equal(manifest.dimensionCoverage.purchaseIntent.supported, 1);
  assert.equal(manifest.dimensionCoverage.socialAttention.missing, 1);

  const report = await readFile(join(result.runDir, 'idea-shortlist.md'), 'utf8');
  assert.match(report, /Source coverage/);
  assert.match(report, /reddit \| blocked/);
  assert.match(report, /Relevance and clustering/);
  assert.match(report, /Evidence dimension coverage/);
});

test('candidate ranking stays inside status and prefers more complete evidence', async () => {
  const outputRoot = await mkdtemp(join(tmpdir(), 'pod-run-'));
  const stronger = idea('idea_z', 'research-qualified');
  stronger.evidenceVector = {
    purchaseIntent: { state: 'supported', observationIds: ['e1'], caveats: [] },
    searchLanguage: { state: 'supported', observationIds: ['g1'], caveats: [] },
  };
  const weaker = idea('idea_a', 'research-qualified');
  weaker.evidenceVector = {
    purchaseIntent: { state: 'supported', observationIds: ['e2'], caveats: ['lower-bound'] },
    searchLanguage: { state: 'missing', observationIds: [], caveats: [] },
  };
  const result = await writeRunArtifacts({
    outputRoot, runId: 'run_ranked', inputManifest: { sha256: 'ranked' },
    normalizedKeywords: [], clusters: [], ideas: [weaker, stronger, idea('idea_0', 'hypothesis')],
    generatedAt: '2026-08-09T03:00:00.000Z', skillVersion: '2.0.0',
  });
  const candidates = (await readFile(join(result.runDir, 'idea-candidates.jsonl'), 'utf8'))
    .trim().split('\n').map(JSON.parse);
  assert.deepEqual(candidates.map((item) => item.ideaId), ['idea_z', 'idea_a', 'idea_0']);
});
