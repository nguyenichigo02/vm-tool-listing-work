import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildDesignBriefPackets } from '../scripts/build-design-brief-input.mjs';

test('builds a compact evidence packet and keeps source phrases in doNotCopy', () => {
  const candidate = { candidateId: 'cand_1', theme: 'run club', lifecycle: 'rising', ipDecision: 'clear-for-ideation', rawPhrases: ['run club'], facets: { buyer: 'self', wearerOrUser: 'runner', occasion: 'group run' }, podTranslation: { productType: 'POD apparel tee', buyerUseMoment: 'group run', printability: 'screen-print friendly' }, observationIds: ['obs_1'], caveats: [] };
  const observations = [{ observationId: 'obs_1', source: 'reddit', sourceGroup: 'community', keywordRaw: 'run club', sourceUrl: 'https://www.reddit.com/r/running/', capturedAt: '2026-08-09T00:00:00.000Z' }];
  const [packet] = buildDesignBriefPackets([candidate], observations);
  assert.deepEqual(packet.evidence.map((item) => item.observationId), ['obs_1']);
  assert.deepEqual(packet.doNotCopy, ['run club']);
  assert.equal(packet.requiredRouteTypes.length, 5);
});
