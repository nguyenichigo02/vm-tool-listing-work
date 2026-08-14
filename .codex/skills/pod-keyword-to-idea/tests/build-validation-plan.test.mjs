import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildValidationPlan } from '../scripts/build-validation-plan.mjs';

const US = { geo: 'US', locale: 'en-US', currency: 'USD' };
const runClub = { candidateId: 'cand_run_club', theme: 'run club', lifecycle: 'rising', ipDecision: 'clear-for-ideation', facets: { product: 'graphic tee' }, podTranslation: { productType: 'POD apparel tee' } };
const teacherGraduation = { candidateId: 'cand_teacher_graduation', theme: 'teacher graduation', lifecycle: 'seasonal', ipDecision: 'clear-for-ideation', facets: { product: 'graphic tee' }, podTranslation: { productType: 'POD apparel tee' } };

test('creates bounded validation steps per candidate without cross-niche seed bleed', () => {
  const plan = buildValidationPlan({ candidates: [runClub, teacherGraduation], targetMarket: US, maxCandidates: 30, maxQueriesPerCandidate: 8, discoveryRunId: 'disc_1', createdAt: '2026-08-09T00:00:00.000Z' });
  assert.ok(plan.steps.every((step) => step.candidateId));
  assert.ok(plan.steps.filter((step) => step.candidateId === runClub.candidateId).every((step) => !/teacher/i.test(step.query)));
  assert.ok(plan.steps.length <= 16);
  assert.equal(plan.schemaVersion, 'pod-validation-plan/v1');
});

test('excludes watchlist and retains review candidates separately', () => {
  const plan = buildValidationPlan({ candidates: [runClub, { ...teacherGraduation, candidateId: 'ip', ipDecision: 'watchlist' }, { ...teacherGraduation, candidateId: 'review', ipDecision: 'review' }], targetMarket: US });
  assert.equal(plan.candidates.some((candidate) => candidate.candidateId === 'ip'), false);
  assert.deepEqual(plan.manualReview, ['review']);
});

test('prioritizes validate candidates ahead of hold candidates', () => {
  const plan = buildValidationPlan({
    candidates: [
      { ...runClub, candidateId: 'hold-first', nicheDecision: 'hold' },
      { ...teacherGraduation, candidateId: 'validate-second', nicheDecision: 'validate' },
      { ...runClub, candidateId: 'quarantine-third', nicheDecision: 'quarantine' },
    ],
    targetMarket: US,
    maxCandidates: 2,
  });
  assert.deepEqual(plan.candidates.map((candidate) => candidate.candidateId), ['validate-second', 'hold-first']);
});

test('uses coverage-first ordering across niche families before taking a second candidate from one family', () => {
  const plan = buildValidationPlan({
    candidates: [
      { ...runClub, candidateId: 'profession-1', nicheDecision: 'validate', nicheDefinition: { family: 'profession-workplace' } },
      { ...runClub, candidateId: 'profession-2', nicheDecision: 'validate', nicheDefinition: { family: 'profession-workplace' } },
      { ...runClub, candidateId: 'pet-1', nicheDecision: 'validate', nicheDefinition: { family: 'pet-owner' } },
      { ...runClub, candidateId: 'hobby-1', nicheDecision: 'validate', nicheDefinition: { family: 'hobby-outdoor' } },
    ],
    targetMarket: US,
    maxCandidates: 3,
  });

  assert.deepEqual(plan.candidates.map((candidate) => candidate.candidateId), [
    'profession-1', 'pet-1', 'hobby-1',
  ]);
});
