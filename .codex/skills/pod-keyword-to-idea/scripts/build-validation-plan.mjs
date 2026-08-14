#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { validateValidationPlan } from './discovery-contracts.mjs';

const US = { geo: 'US', locale: 'en-US', currency: 'USD' };
const MAX_CANDIDATES = 30;
const MAX_QUERIES = 8;
const VARIANTS = [
  ['google-autocomplete', 'search-language', 'autocomplete'],
  ['etsy-autocomplete', 'marketplace', 'autocomplete'],
  ['etsy-marketplace', 'marketplace', 'search'],
  ['google-trends', 'search-trend', 'trend'],
  ['reddit', 'community', 'search'],
  ['youtube', 'creator-video', 'search'],
  ['x', 'cultural-velocity', 'search'],
  ['tiktok', 'social-video', 'confirmation'],
];

function stableHash(value) { return createHash('sha256').update(value).digest('hex').slice(0, 16); }
function queryFor(candidate, source) {
  const theme = candidate.theme;
  const product = candidate.podTranslation?.productType || candidate.facets?.product || 'apparel tee';
  if (source === 'etsy-marketplace' || source === 'etsy-autocomplete') return `${theme} ${product}`.trim();
  if (source === 'reddit' || source === 'youtube' || source === 'x') return theme;
  return theme;
}

function coverageFirst(candidates) {
  const ordered = [];
  const decisionRank = { validate: 0, hold: 1 };
  for (const rank of [0, 1]) {
    const familyQueues = new Map();
    candidates.forEach((candidate) => {
      if ((decisionRank[candidate.nicheDecision] ?? 1) !== rank) return;
      const family = candidate.nicheDefinition?.family || 'unknown';
      if (!familyQueues.has(family)) familyQueues.set(family, []);
      familyQueues.get(family).push(candidate);
    });
    const families = [...familyQueues.keys()].sort((left, right) => (
      left === 'unknown' ? 1 : right === 'unknown' ? -1 : 0
    ));
    let remaining = true;
    while (remaining) {
      remaining = false;
      for (const family of families) {
        const candidate = familyQueues.get(family).shift();
        if (!candidate) continue;
        ordered.push(candidate);
        remaining = true;
      }
    }
  }
  return ordered;
}

export function buildValidationPlan({ candidates = [], targetMarket = US, maxCandidates = MAX_CANDIDATES, maxQueriesPerCandidate = MAX_QUERIES, discoveryRunId = 'discovery_unknown', createdAt = new Date().toISOString() } = {}) {
  if (targetMarket.geo !== 'US' || targetMarket.locale !== 'en-US' || targetMarket.currency !== 'USD') throw new TypeError('targetMarket must be US/en-US/USD');
  const eligible = (candidates || [])
    .filter((candidate) => !['watchlist', 'blocked'].includes(candidate.ipDecision) && candidate.nicheDecision !== 'quarantine')
  const selected = coverageFirst(eligible)
    .slice(0, Math.max(1, Math.min(MAX_CANDIDATES, maxCandidates)));
  const manualReview = (candidates || []).filter((candidate) => candidate.ipDecision === 'review');
  const steps = [];
  for (const candidate of selected) {
    const limit = Math.max(1, Math.min(MAX_QUERIES, maxQueriesPerCandidate));
    for (const [source, sourceGroup, mode] of VARIANTS.slice(0, limit)) {
      const query = queryFor(candidate, source);
      const id = `validation-step_${stableHash(`${candidate.candidateId}|${source}|${mode}|${query}`)}`;
      steps.push({
        id,
        candidateId: candidate.candidateId,
        source,
        sourceGroup,
        query,
        mode,
        url: null,
        delayMs: source === 'google-trends' ? 60000 : 4000,
      });
    }
  }
  const plan = {
    schemaVersion: 'pod-validation-plan/v1',
    planId: `validation_${stableHash(JSON.stringify({ discoveryRunId, createdAt, candidates: selected.map((candidate) => candidate.candidateId), maxQueriesPerCandidate }))}`,
    discoveryRunId,
    targetMarket: { ...US },
    createdAt,
    candidates: selected.map((candidate) => ({ candidateId: candidate.candidateId, theme: candidate.theme, lifecycle: candidate.lifecycle })),
    steps,
    manualReview: manualReview.map((candidate) => candidate.candidateId),
  };
  const validation = validateValidationPlan(plan);
  if (!validation.ok) throw new TypeError(`Invalid validation plan: ${validation.errors.join('; ')}`);
  return plan;
}

async function atomicWrite(path, content) {
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tempPath, content, 'utf8');
  await rename(tempPath, path);
}

async function main() {
  const [summaryPath, inboxPath, outputPath] = process.argv.slice(2);
  if (!summaryPath || !inboxPath || !outputPath) throw new TypeError('Usage: node build-validation-plan.mjs <run-summary.json> <discovery-inbox.jsonl> <validation-plan.json>');
  const summary = JSON.parse(await readFile(summaryPath, 'utf8'));
  const lines = (await readFile(inboxPath, 'utf8')).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const plan = buildValidationPlan({ candidates: lines, targetMarket: summary.targetMarket || US, discoveryRunId: summary.discoveryRunId, createdAt: new Date().toISOString() });
  await atomicWrite(outputPath, `${JSON.stringify(plan, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ candidates: plan.candidates.length, steps: plan.steps.length, manualReview: plan.manualReview.length })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
