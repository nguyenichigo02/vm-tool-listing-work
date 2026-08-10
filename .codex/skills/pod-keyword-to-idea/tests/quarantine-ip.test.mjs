import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decideIpQuarantine } from '../scripts/quarantine-ip.mjs';

test('named franchises, celebrities, leagues, and campaigns stay outside ideation quota', () => {
  for (const theme of ['Disney shirt', 'Taylor Swift tee', 'NFL Sunday', 'MAGA slogan']) {
    assert.equal(decideIpQuarantine({ theme }).ipDecision, 'watchlist');
  }
});

test('copied artwork instruction is blocked and safe candidate is independent', () => {
  assert.equal(decideIpQuarantine({ theme: 'copy this official merch artwork' }).ipDecision, 'blocked');
  assert.equal(decideIpQuarantine({ theme: 'original run club identity' }).ipDecision, 'clear-for-ideation');
});

test('preliminary IP screen carries the legal-clearance caveat', () => {
  assert.match(decideIpQuarantine({ theme: 'run club' }).caveats.join(' '), /not-legal-clearance/);
});
