import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function jsonl(records) {
  const text = (records || []).map((record) => JSON.stringify(record)).join('\n');
  return text ? `${text}\n` : '';
}

async function atomicWrite(path, content) {
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempPath, content, 'utf8');
  await rename(tempPath, path);
}

function countReasons(rejected) {
  const counts = {};
  rejected.flatMap((idea) => idea.rejectionReasons || []).forEach((reason) => {
    counts[reason] = (counts[reason] || 0) + 1;
  });
  return counts;
}

function cell(value) {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function summarizeSourceCoverage(inputManifest) {
  const coverage = {};
  for (const header of inputManifest.runHeaders || []) {
    for (const sourceRun of header.sourceRuns || []) {
      const current = coverage[sourceRun.source];
      if (!current) {
        coverage[sourceRun.source] = {
          status: sourceRun.status,
          observationCount: sourceRun.observationCount || 0,
        };
        continue;
      }
      current.observationCount += sourceRun.observationCount || 0;
      if (current.status !== sourceRun.status) current.status = 'partial';
    }
  }
  return coverage;
}

function summarizeClusters(clusters) {
  return {
    quarantined: clusters.filter((cluster) => cluster.quarantined).length,
    split: clusters.filter((cluster) => (cluster.splitReasons || []).length > 0).length,
  };
}

function summarizeDimensions(ideas) {
  const coverage = {};
  for (const idea of ideas) {
    for (const [name, dimension] of Object.entries(idea.evidenceVector || {})) {
      const state = dimension.state || dimension.status || 'unknown';
      coverage[name] ||= {};
      coverage[name][state] = (coverage[name][state] || 0) + 1;
    }
  }
  return coverage;
}

function evidenceRank(idea) {
  const dimensions = Object.values(idea.evidenceVector || {});
  return {
    supported: dimensions.filter((dimension) => (dimension.state || dimension.status) === 'supported').length,
    observations: dimensions.reduce((count, dimension) => count + (dimension.observationIds || []).length, 0),
    caveats: dimensions.reduce((count, dimension) => count + (dimension.caveats || []).length, 0),
  };
}

function compareIdeas(left, right) {
  const statusOrder = { 'research-qualified': 0, hypothesis: 1, rejected: 2 };
  const statusDiff = (statusOrder[left.status] ?? 9) - (statusOrder[right.status] ?? 9);
  if (statusDiff) return statusDiff;
  const leftRank = evidenceRank(left);
  const rightRank = evidenceRank(right);
  return rightRank.supported - leftRank.supported
    || rightRank.observations - leftRank.observations
    || leftRank.caveats - rightRank.caveats
    || left.ideaId.localeCompare(right.ideaId);
}

function buildReport({
  normalizedKeywords, clusters, qualified, hypotheses, rejected,
  sourceCoverage, relevanceCounts, clusterStats, dimensionCoverage,
}) {
  const ideaRows = qualified.map((idea) => [
    idea.status,
    idea.title,
    `${idea.buyer} / ${idea.wearerOrUser}`,
    idea.productTypes.join(', '),
    idea.evidence.sourceTypes.join(', '),
    idea.evidence.caveats?.join(', ') || 'none recorded',
    'Run IP check, listing test, and paid/organic demand validation.',
  ].map(cell).join(' | '));
  const rejectionLines = rejected.length
    ? rejected.map((idea) => `- ${idea.ideaId}: ${(idea.rejectionReasons || []).join('; ')}`).join('\n')
    : '- None.';

  return `# POD idea shortlist

## Executive summary

${qualified.length} research-qualified, ${hypotheses.length} hypothesis/review-only, and ${rejected.length} rejected ideas were retained in this run.

## Data coverage

- Keywords: ${normalizedKeywords.length}
- Clusters: ${clusters.length}
- Generated ideas: ${qualified.length + hypotheses.length + rejected.length}

## Source coverage

Source | Status | Observations
---|---|---
${Object.entries(sourceCoverage).map(([source, value]) =>
    `${cell(source)} | ${cell(value.status)} | ${value.observationCount}`).join('\n') || '—|No v2 run header supplied|0'}

## Relevance and clustering

- Relevant: ${relevanceCounts.relevant || 0}
- Review: ${relevanceCounts.review || 0}
- Irrelevant: ${relevanceCounts.irrelevant || 0}
- Quarantined clusters: ${clusterStats.quarantined}
- Split clusters: ${clusterStats.split}

## Evidence dimension coverage

Dimension | States
---|---
${Object.entries(dimensionCoverage).map(([dimension, states]) =>
    `${cell(dimension)} | ${cell(Object.entries(states).map(([state, count]) => `${state}: ${count}`).join(', '))}`).join('\n') || '—|No evidence vectors'}

## Top clusters

${clusters.slice(0, 10).map((cluster) =>
    `- ${cluster.clusterId}: ${(cluster.memberKeywords || cluster.memberKeywordIds || []).join(', ')}`).join('\n') || '- None.'}

## Idea table

Status | Idea | Buyer / wearer | Product | Evidence | Caveats | Next validation
---|---|---|---|---|---|---
${ideaRows.join('\n') || '—|No idea passed all gates|—|—|—|See rejected section|Collect stronger evidence'}

## Evidence and caveats

Observed inputs, inferences, and recommendations remain separate. Social attention and ad longevity are not purchase intent.

## Risks requiring checks

${rejectionLines}

## Validation next steps

1. Run official trademark/copyright and marketplace policy checks.
2. Validate buyer language and product fit with a listing or landing-page test.
3. Measure impressions, clicks, add-to-cart, and purchases before calling an idea commercially validated.
`;
}

export async function writeRunArtifacts({
  outputRoot,
  runId,
  inputManifest,
  normalizedKeywords,
  clusters,
  ideas,
  generatedAt,
  skillVersion,
}) {
  if (!/^[a-zA-Z0-9_-]+$/.test(runId)) throw new TypeError('runId contains unsafe characters');
  const runDir = join(outputRoot, runId);
  await mkdir(runDir, { recursive: true });

  const orderedIdeas = [...ideas].sort(compareIdeas);
  const qualified = orderedIdeas.filter((idea) => idea.status === 'research-qualified');
  const hypotheses = orderedIdeas.filter((idea) => idea.status === 'hypothesis');
  const rejected = orderedIdeas.filter((idea) => idea.status === 'rejected');
  const candidates = [...qualified, ...hypotheses];
  const sourceCoverage = summarizeSourceCoverage(inputManifest);
  const relevanceCounts = inputManifest.relevanceCounts || normalizedKeywords.reduce((counts, keyword) => {
    const status = keyword.relevance?.status || 'unknown';
    counts[status] = (counts[status] || 0) + 1;
    return counts;
  }, {});
  const clusterStats = summarizeClusters(clusters);
  const dimensionCoverage = summarizeDimensions(orderedIdeas);
  const manifest = {
    runId,
    schemaVersion: 'pod-idea-card/v1',
    skillVersion,
    generatedAt,
    inputSha256: inputManifest.sha256,
    counts: {
      normalizedKeywords: normalizedKeywords.length,
      clusters: clusters.length,
      generated: orderedIdeas.length,
      shortlisted: qualified.length,
      candidateOnly: hypotheses.length,
      rejected: rejected.length,
    },
    rejectedReasons: countReasons(rejected),
    sourceCoverage,
    relevanceCounts,
    clusterStats,
    dimensionCoverage,
    ideaIds: orderedIdeas.map((idea) => idea.ideaId),
  };

  await Promise.all([
    atomicWrite(join(runDir, 'input-manifest.json'), `${JSON.stringify(inputManifest, null, 2)}\n`),
    atomicWrite(join(runDir, 'normalized-keywords.jsonl'), jsonl(normalizedKeywords)),
    atomicWrite(join(runDir, 'clusters.jsonl'), jsonl(clusters)),
    atomicWrite(join(runDir, 'idea-candidates.jsonl'), jsonl(candidates)),
    atomicWrite(join(runDir, 'idea-rejected.jsonl'), jsonl(rejected)),
    atomicWrite(join(runDir, 'idea-shortlist.md'), buildReport({
      normalizedKeywords,
      clusters,
      qualified,
      hypotheses,
      rejected,
      sourceCoverage,
      relevanceCounts,
      clusterStats,
      dimensionCoverage,
    })),
    atomicWrite(join(runDir, 'run-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`),
  ]);

  return { runDir, manifest };
}

function discoveryJsonl(records) {
  const text = (records || []).map((record) => JSON.stringify(record)).join('\n');
  return text ? `${text}\n` : '';
}

function assertReconciledCandidates({ discoveryInbox, selected, ipWatchlist, rejected, needsReview }) {
  const buckets = [selected, ipWatchlist, rejected, needsReview];
  const allInput = (discoveryInbox || []).map((candidate) => candidate.candidateId);
  const allOutput = buckets.flat().map((candidate) => candidate.candidateId);
  if (new Set(allInput).size !== allInput.length) throw new TypeError('discovery inbox contains duplicate candidate IDs');
  if (new Set(allOutput).size !== allOutput.length) throw new TypeError('terminal candidate buckets overlap');
  if (allInput.length !== allOutput.length || allInput.some((id) => !new Set(allOutput).has(id))) {
    throw new TypeError('raw candidates do not reconcile to selected, watchlist, rejected, and needs-review buckets');
  }
}

function buildDiscoveryBriefs(opportunities = []) {
  return `# POD design briefs\n\n${opportunities.map((opportunity) => [
    `## ${opportunity.opportunityId || opportunity.candidateId}`,
    `- Lifecycle: ${opportunity.lifecycle || 'unknown'}${opportunity.expiresAt ? ` (expires ${opportunity.expiresAt})` : ''}`,
    `- Buyer / wearer / use: ${opportunity.buyer || '—'} / ${opportunity.wearerOrUser || '—'} / ${opportunity.useMoment || '—'}`,
    `- Original premise: ${opportunity.premise || '—'}`,
    `- Evidence IDs: ${(opportunity.observationIds || []).join(', ') || '—'}`,
    `- Qualification: ${(opportunity.qualificationReasons || []).join('; ') || '—'}`,
    ...((opportunity.routes || []).map((route) => `  - ${route.type}: ${route.premise}; ${route.compositionMechanic}; placement ${route.garmentPlacement}; print ${route.printConstraints}`)),
    `- Caveats: ${(opportunity.caveats || []).join('; ') || 'none recorded'}`,
    '',
  ].join('\n')).join('\n') || 'No selected design opportunities.\n'}\n## Next validation\n\nValidate trademarks/copyright, buyer language, garment mockups, and compliant listing performance before treating any idea as commercially proven.\n`;
}

function tallyBy(items, selector) {
  const counts = {};
  for (const item of items || []) {
    const key = selector(item) || 'unknown';
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function summarizeNicheCoverage(inputManifest, discoveryInbox) {
  const requiredFamilies = [...new Set(
    inputManifest?.preset?.coverageBuckets
      || inputManifest?.discoveryHeaders?.[0]?.preset?.coverageBuckets
      || [],
  )];
  const observedFamilies = [...new Set((discoveryInbox || [])
    .map((candidate) => candidate.nicheDefinition?.family)
    .filter((family) => family && family !== 'unknown'))].sort();
  const observed = new Set(observedFamilies);
  const missingFamilies = requiredFamilies.filter((family) => !observed.has(family));
  return {
    requiredFamilies,
    observedFamilies,
    missingFamilies,
    complete: requiredFamilies.length > 0 && missingFamilies.length === 0,
  };
}

export async function writeDiscoveryArtifacts({
  outputRoot,
  runId,
  inputManifest = {},
  rawObservations = [],
  discoveryInbox = [],
  selected = [],
  ipWatchlist = [],
  rejected = [],
  needsReview = [],
  designOpportunities = selected,
  promptPack = [],
  generatedAt = new Date().toISOString(),
  skillVersion = '2.0.0',
  competitorReport = null,
}) {
  if (!/^[a-zA-Z0-9_-]+$/.test(runId)) throw new TypeError('runId contains unsafe characters');
  assertReconciledCandidates({ discoveryInbox, selected, ipWatchlist, rejected, needsReview });
  const runDir = join(outputRoot, runId);
  await mkdir(runDir, { recursive: true });
  const summary = {
    schemaVersion: 'pod-discovery-analysis-run/v1',
    runId,
    generatedAt,
    skillVersion,
    inputSha256: inputManifest.sha256 || null,
    targetMarket: { geo: 'US', locale: 'en-US', currency: 'USD' },
    counts: {
      rawObservations: rawObservations.length,
      discoveryCandidates: discoveryInbox.length,
      selected: selected.length,
      ipWatchlist: ipWatchlist.length,
      rejected: rejected.length,
      needsReview: needsReview.length,
      promptPacks: promptPack.length,
    },
    nicheDecisions: tallyBy(discoveryInbox, (candidate) => candidate.nicheDecision),
    nicheFamilies: tallyBy(discoveryInbox, (candidate) => candidate.nicheDefinition?.family),
    nicheCoverage: summarizeNicheCoverage(inputManifest, discoveryInbox),
    competitorEvidenceAttached: Boolean(competitorReport),
    sourceCoverage: inputManifest.sourceCoverage || inputManifest.discoveryHeaders || {},
    warnings: inputManifest.warnings || [],
  };
  await Promise.all([
    atomicWrite(join(runDir, 'run-summary.json'), `${JSON.stringify(summary, null, 2)}\n`),
    atomicWrite(join(runDir, 'raw-observations.jsonl'), discoveryJsonl(rawObservations)),
    atomicWrite(join(runDir, 'discovery-inbox.jsonl'), discoveryJsonl(discoveryInbox)),
    atomicWrite(join(runDir, 'ip-watchlist.jsonl'), discoveryJsonl(ipWatchlist)),
    atomicWrite(join(runDir, 'design-opportunities.jsonl'), discoveryJsonl(designOpportunities)),
    atomicWrite(join(runDir, 'design-briefs.md'), buildDiscoveryBriefs(designOpportunities)),
    atomicWrite(join(runDir, 'prompt-pack.json'), `${JSON.stringify(promptPack, null, 2)}\n`),
    atomicWrite(join(runDir, 'rejected-candidates.jsonl'), discoveryJsonl([...rejected, ...needsReview])),
  ]);
  return { runDir, summary };
}
