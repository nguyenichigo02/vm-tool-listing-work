import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classifyLifecycle } from '../scripts/classify-lifecycle.mjs';

const NOW = '2026-08-09T00:00:00.000Z';

test('does not call one large snapshot Rising', () => {
  const decision = classifyLifecycle({ candidateId: 'one', lifecycle: 'unknown' }, [], NOW);
  assert.equal(decision.lifecycle, 'unknown');
  assert.equal(decision.velocityState, 'not-comparable');
});

test('gives Flash a 72-hour maximum expiry', () => {
  const decision = classifyLifecycle({ candidateId: 'flash', lifecycle: 'flash' }, [], NOW);
  assert.equal(decision.lifecycle, 'flash');
  assert.ok(Date.parse(decision.expiresAt) - Date.parse(NOW) <= 72 * 60 * 60 * 1000);
});

test('classifies repeated comparable history as durable', () => {
  const decision = classifyLifecycle({ candidateId: 'durable', lifecycle: 'unknown' }, [
    { capturedAt: '2026-07-01T00:00:00.000Z' }, { capturedAt: '2026-07-20T00:00:00.000Z' }, { capturedAt: '2026-08-01T00:00:00.000Z' },
  ], NOW);
  assert.equal(decision.lifecycle, 'durable');
  assert.equal(decision.velocityState, 'recurring');
});
