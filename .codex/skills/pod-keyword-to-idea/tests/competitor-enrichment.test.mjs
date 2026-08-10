import assert from 'node:assert/strict';
import { test } from 'node:test';

import { attachCompetitorEvidence } from '../scripts/attach-competitor-evidence.mjs';

test('competitor evidence adds creative and longevity observations without changing qualification', () => {
  const opportunity = { opportunityId: 'opp_1', lifecycle: 'rising', ipDecision: 'clear-for-ideation', sourceGroups: ['marketplace'], qualification: 'qualified' };
  const [enriched] = attachCompetitorEvidence([opportunity], { creativeFamilies: ['minimal badge'], offers: ['bundle'], formats: ['tee'], longevityNotes: ['observed 21 days'], roas: 99, observationIds: ['ad_1'] });
  assert.equal(enriched.qualification, 'qualified');
  assert.equal(enriched.lifecycle, 'rising');
  assert.equal('roas' in enriched.competitorEvidence, false);
  assert.deepEqual(enriched.competitorEvidence.observationIds, ['ad_1']);
});
