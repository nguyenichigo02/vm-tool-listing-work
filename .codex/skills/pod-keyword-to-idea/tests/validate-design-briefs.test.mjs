import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildDesignBriefPackets } from '../scripts/build-design-brief-input.mjs';
import { validateDesignOpportunities } from '../scripts/validate-design-briefs.mjs';

const routeTypes = ['typography-first', 'badge-emblem', 'original-mascot', 'visual-metaphor', 'personalization-experimental'];
function routes() { return routeTypes.map((type, index) => ({ type, compositionMechanic: `mechanic-${index}`, premise: 'original premise', hierarchy: 'headline then icon', typography: 'bold sans', assetDirection: 'original geometric asset', garmentPlacement: 'left chest', printConstraints: 'two inks', thumbnailCheck: 'readable at thumbnail' })); }

test('accepts exactly five different mechanisms for each evidence-backed idea', () => {
  const candidate = { candidateId: 'cand_1', theme: 'run club', lifecycle: 'rising', ipDecision: 'clear-for-ideation', rawPhrases: ['SOURCE PHRASE'], facets: { buyer: 'self', wearerOrUser: 'runner', occasion: 'group run' }, podTranslation: { productType: 'POD apparel tee', buyerUseMoment: 'group run', printability: 'screen-print friendly' }, observationIds: ['obs_1'], caveats: [] };
  const packet = buildDesignBriefPackets([candidate], [{ observationId: 'obs_1', source: 'reddit', sourceGroup: 'community', keywordRaw: 'SOURCE PHRASE', sourceUrl: 'https://www.reddit.com/r/running/', capturedAt: '2026-08-09T00:00:00.000Z' }]);
  const opportunity = { schemaVersion: 'pod-design-opportunity/v1', opportunityId: 'opp_1', candidateId: 'cand_1', lifecycle: 'rising', premise: 'original runner identity', buyer: 'self', wearerOrUser: 'runner', useMoment: 'group run', observationIds: ['obs_1'], ipDecision: 'clear-for-ideation', qualificationReasons: ['two sources'], caveats: [], routes: routes(), lightDarkTokens: { light: { inkPrimary: '#111' }, dark: { inkPrimary: '#fff' } } };
  const [idea] = validateDesignOpportunities([opportunity], packet);
  assert.deepEqual(idea.routes.map((route) => route.type), routeTypes);
  assert.equal(new Set(idea.routes.map((route) => route.compositionMechanic)).size, 5);
});

test('rejects copied evidence phrase and unknown observation IDs', () => {
  const packet = [{ candidateId: 'cand_1', evidence: [{ observationId: 'obs_1' }], doNotCopy: ['SOURCE PHRASE'] }];
  const opportunity = { schemaVersion: 'pod-design-opportunity/v1', opportunityId: 'opp_1', candidateId: 'cand_1', lifecycle: 'rising', premise: 'original', buyer: 'self', wearerOrUser: 'runner', useMoment: 'run', observationIds: ['obs_2'], ipDecision: 'clear-for-ideation', qualificationReasons: ['evidence'], caveats: [], routes: routes().map((route) => ({ ...route, premise: 'SOURCE PHRASE' })), lightDarkTokens: { light: {}, dark: {} } };
  assert.throws(() => validateDesignOpportunities([opportunity], packet), /unknown observationId|copies source phrase/);
});
