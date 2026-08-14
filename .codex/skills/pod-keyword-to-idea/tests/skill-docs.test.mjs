import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const skillRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('skill documents the v1/v2 input union and required relevance-first workflow', async () => {
  const skill = await readFile(join(skillRoot, 'SKILL.md'), 'utf8');
  assert.match(skill, /pod-keyword-signal\/v1/);
  assert.match(skill, /pod-run-header\/v2/);
  assert.match(skill, /classify.*relevance/i);
  assert.match(skill, /seven artifacts/i);
  assert.match(skill, /pod-relevance-policy\.md/);
});

test('relevance policy states audit retention, irrelevant exclusion, and IP quarantine', async () => {
  const policy = await readFile(join(skillRoot, 'references/pod-relevance-policy.md'), 'utf8');
  assert.match(policy, /retain.*audit/i);
  assert.match(policy, /irrelevant.*cluster/i);
  assert.match(policy, /IP.*quarantine/i);
});

test('skill documents broad niche discovery and honest scorecard semantics', async () => {
  const skill = await readFile(join(skillRoot, 'SKILL.md'), 'utf8');
  assert.match(skill, /US Broad Niche Discovery/);
  assert.match(skill, /niche scorecard/i);
  assert.match(skill, /20.?30 niche candidates/i);
  assert.match(skill, /missing metrics/i);
});
