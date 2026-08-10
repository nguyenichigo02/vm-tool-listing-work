import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mergeValidationEvidence } from '../scripts/merge-validation-evidence.mjs';

test('evidence attaches only by derivedFromCandidateId, never lexical similarity', () => {
  const candidates = [{ candidateId: 'cand_run', theme: 'run club', sourceGroups: ['community'] }, { candidateId: 'cand_nurse', theme: 'nurse', sourceGroups: ['community'] }];
  const observations = [
    { observationId: 'obs_run', sourceGroup: 'marketplace', rawEvidence: { derivedFromCandidateId: 'cand_run' }, keywordRaw: 'nurse shirt' },
    { observationId: 'obs_unowned', sourceGroup: 'marketplace', rawEvidence: {}, keywordRaw: 'run club shirt' },
  ];
  const merged = mergeValidationEvidence(candidates, observations);
  assert.deepEqual(merged[0].validationObservationIds, ['obs_run']);
  assert.deepEqual(merged[1].validationObservationIds, []);
});
