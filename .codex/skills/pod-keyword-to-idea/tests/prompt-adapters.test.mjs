import assert from 'node:assert/strict';
import { test } from 'node:test';

import { adaptPrompt, buildCanonicalPrompt } from '../scripts/prompt-adapters.mjs';

const route = { type: 'typography-first', compositionMechanic: 'stacked type lockup', hook: null, premise: 'original runner identity', hierarchy: 'large headline then small marker', typography: 'bold condensed sans', assetDirection: 'original geometric track marks', garmentPlacement: 'left chest', forbiddenElements: ['source phrase'] };

test('adapters preserve wording and composition invariants', () => {
  const canonical = buildCanonicalPrompt(route);
  for (const model of ['chatgpt-image', 'ideogram', 'midjourney']) {
    const adapted = adaptPrompt(canonical, model);
    assert.equal(adapted.designText, canonical.designText);
    assert.equal(adapted.compositionId, canonical.compositionId);
    assert.deepEqual(adapted.forbiddenElements, canonical.forbiddenElements);
  }
});

test('adapters are syntax-only and reject unsupported model names', () => {
  assert.throws(() => adaptPrompt(buildCanonicalPrompt(route), 'unknown'), /Unsupported/);
  assert.match(adaptPrompt(buildCanonicalPrompt(route), 'ideogram').prompt, /TEXT RENDERING/);
});
