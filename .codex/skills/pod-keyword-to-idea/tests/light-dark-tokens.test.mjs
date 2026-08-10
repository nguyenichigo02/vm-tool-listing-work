import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildLightDarkTokens } from '../scripts/light-dark-tokens.mjs';

test('light and dark variants preserve composition and wording', () => {
  const tokens = buildLightDarkTokens({ compositionId: 'composition_1', hook: 'original hook', hierarchy: 'headline then icon' });
  assert.equal(tokens.light.compositionId, undefined);
  assert.equal(tokens.compositionId, 'composition_1');
  assert.equal(tokens.wording, 'original hook');
  assert.equal(tokens.hierarchy, 'headline then icon');
  assert.notEqual(tokens.light.inkPrimary, tokens.dark.inkPrimary);
  assert.deepEqual(Object.keys(tokens.light), Object.keys(tokens.dark));
});
