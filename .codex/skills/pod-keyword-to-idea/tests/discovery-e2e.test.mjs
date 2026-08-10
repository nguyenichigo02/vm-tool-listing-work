import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { parseInputText } from '../scripts/validate-input.mjs';
import { buildDiscoveryInbox } from '../scripts/build-discovery-inbox.mjs';
import { classifyLifecycle } from '../scripts/classify-lifecycle.mjs';
import { decideIpQuarantine } from '../scripts/quarantine-ip.mjs';
import { buildValidationPlan } from '../scripts/build-validation-plan.mjs';
import { mergeValidationEvidence } from '../scripts/merge-validation-evidence.mjs';
import { selectBalancedOpportunities } from '../scripts/select-opportunities.mjs';
import { buildDesignBriefPackets } from '../scripts/build-design-brief-input.mjs';
import { validateDesignOpportunities } from '../scripts/validate-design-briefs.mjs';
import { adaptPrompt, buildCanonicalPrompt } from '../scripts/prompt-adapters.mjs';
import { buildLightDarkTokens } from '../scripts/light-dark-tokens.mjs';
import { writeDiscoveryArtifacts } from '../scripts/write-run-artifacts.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const routeTypes = ['typography-first', 'badge-emblem', 'original-mascot', 'visual-metaphor', 'personalization-experimental'];

function makeRoutes() {
  return routeTypes.map((type, index) => ({ type, compositionMechanic: `golden-mechanic-${index}`, premise: `original route premise ${index}`, hierarchy: 'headline then supporting mark', typography: 'bold readable sans', assetDirection: `original geometric asset ${index}`, garmentPlacement: 'left chest', printConstraints: 'two inks, DTG safe', thumbnailCheck: 'legible at thumbnail' }));
}

test('golden two-pass discovery to design artifacts preserves every critical branch', async () => {
  const fixture = await readFile(join(here, 'fixtures/golden-discovery-run.ndjson'), 'utf8');
  const parsed = parseInputText(fixture, 'golden-discovery-run.ndjson');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.headers.discovery.discoveryRunId, 'golden_discovery_1');
  assert.equal(parsed.records.some((record) => record.source === 'x'), true);
  assert.equal(parsed.records.some((record) => record.source === 'x' && record.geoConfidence === 'page'), true);

  const inbox = buildDiscoveryInbox(parsed.records, { filters: {} });
  assert.ok(inbox.length >= 5);
  assert.equal(inbox.some((candidate) => /taylor swift/i.test(candidate.theme) && candidate.ipDecision === 'watchlist'), true);
  assert.equal(inbox.some((candidate) => candidate.caveats.includes('social-only-evidence-is-not-purchase-intent')), true);

  const enrichedCandidates = inbox.map((candidate, index) => {
    const lifecycle = /run club/i.test(candidate.theme) ? 'rising' : /teacher graduation/i.test(candidate.theme) ? 'seasonal' : /sunset/i.test(candidate.theme) ? 'durable' : 'unknown';
    const lifecycleDecision = classifyLifecycle({ ...candidate, lifecycle }, [], '2026-08-09T02:00:00.000Z');
    const ip = decideIpQuarantine(candidate);
    const isSafe = ip.ipDecision === 'clear-for-ideation';
    const needsBuyer = isSafe && lifecycle !== 'unknown';
    return {
      ...candidate,
      lifecycle: lifecycleDecision.lifecycle,
      expiresAt: lifecycleDecision.expiresAt,
      ipDecision: ip.ipDecision,
      ipReasons: ip.reasons,
      facets: { ...candidate.facets, buyer: needsBuyer ? (candidate.facets.buyer || 'self') : candidate.facets.buyer, wearerOrUser: needsBuyer ? (candidate.facets.wearerOrUser || 'community member') : candidate.facets.wearerOrUser, occasion: candidate.facets.occasion || (lifecycle === 'seasonal' ? 'graduation' : 'daily wear') },
      podTranslation: { ...candidate.podTranslation, buyerUseMoment: needsBuyer ? candidate.podTranslation.buyerUseMoment : candidate.podTranslation.buyerUseMoment },
      creativeDepth: needsBuyer && !/sunset palette/i.test(candidate.theme),
      sourceGroups: /run club/i.test(candidate.theme) ? ['marketplace', 'community'] : candidate.sourceGroups,
      evidenceCompleteness: { sourceGroupCount: /run club/i.test(candidate.theme) ? 2 : candidate.sourceGroups.length, observationCount: candidate.observationIds.length },
      visualExpressions: needsBuyer ? ['type', 'badge', 'mascot', 'metaphor', 'personalized'] : [],
      _index: index,
    };
  });

  const validationPlan = buildValidationPlan({ candidates: enrichedCandidates, targetMarket: { geo: 'US', locale: 'en-US', currency: 'USD' }, discoveryRunId: 'golden_discovery_1', createdAt: '2026-08-09T02:00:00.000Z' });
  assert.equal(validationPlan.schemaVersion, 'pod-validation-plan/v1');
  assert.equal(validationPlan.candidates.some((candidate) => /taylor/i.test(candidate.theme)), false);
  const validationObservations = parsed.records.filter((record) => ['run club shirt', 'teacher graduation shirt'].includes(record.keywordRaw)).map((record) => ({ ...record, mode: 'validation', rawEvidence: { ...(record.rawEvidence || {}), derivedFromCandidateId: enrichedCandidates.find((candidate) => candidate.theme === record.keywordRaw)?.candidateId } })).filter((record) => record.rawEvidence.derivedFromCandidateId);
  const merged = mergeValidationEvidence(enrichedCandidates, validationObservations);
  const selection = selectBalancedOpportunities(merged);
  assert.ok(selection.selected.length < 20);
  assert.equal(selection.ipWatchlist.some((candidate) => /taylor/i.test(candidate.theme)), true);
  assert.equal(selection.selected.some((candidate) => candidate.caveats.includes('social-only-evidence-is-not-purchase-intent')), false);

  const packets = buildDesignBriefPackets(selection.selected, [...parsed.records, ...validationObservations]);
  const authored = selection.selected.map((candidate, index) => ({
    schemaVersion: 'pod-design-opportunity/v1', opportunityId: `gold_opp_${index}`, candidateId: candidate.candidateId, lifecycle: candidate.lifecycle, expiresAt: candidate.expiresAt || null, premise: `original apparel identity concept ${index}`, buyer: candidate.facets.buyer, wearerOrUser: candidate.facets.wearerOrUser, useMoment: candidate.podTranslation.buyerUseMoment, observationIds: packets.find((packet) => packet.candidateId === candidate.candidateId)?.evidence.map((item) => item.observationId) || candidate.observationIds.slice(0, 1), ipDecision: 'clear-for-ideation', qualificationReasons: ['golden evidence-backed selection'], caveats: [], routes: makeRoutes(), lightDarkTokens: buildLightDarkTokens(makeRoutes()[0]),
  }));
  const opportunities = validateDesignOpportunities(authored, packets);
  assert.ok(opportunities.every((opportunity) => opportunity.routes.length === 5));
  const canonical = buildCanonicalPrompt(opportunities[0].routes[0]);
  assert.equal(adaptPrompt(canonical, 'ideogram').compositionId, canonical.compositionId);
  assert.equal(buildLightDarkTokens(opportunities[0].routes[0]).compositionId, buildLightDarkTokens(opportunities[0].routes[0]).compositionId);

  const outputRoot = await mkdtemp(join(tmpdir(), 'pod-golden-'));
  const result = await writeDiscoveryArtifacts({ outputRoot, runId: 'golden_output', inputManifest: parsed.headers.discovery, rawObservations: parsed.records, discoveryInbox: enrichedCandidates, selected: selection.selected, ipWatchlist: selection.ipWatchlist, rejected: selection.rejected, needsReview: selection.needsReview, designOpportunities: opportunities, promptPack: opportunities.map((opportunity) => ({ schemaVersion: 'pod-prompt-pack/v1', opportunityId: opportunity.opportunityId, canonical, adapters: { 'chatgpt-image': adaptPrompt(canonical, 'chatgpt-image'), ideogram: adaptPrompt(canonical, 'ideogram'), midjourney: adaptPrompt(canonical, 'midjourney') }, light: buildLightDarkTokens(opportunity.routes[0]).light, dark: buildLightDarkTokens(opportunity.routes[0]).dark })), generatedAt: '2026-08-09T02:00:00.000Z' });
  assert.equal(result.summary.counts.discoveryCandidates, result.summary.counts.selected + result.summary.counts.ipWatchlist + result.summary.counts.rejected + result.summary.counts.needsReview);
});
