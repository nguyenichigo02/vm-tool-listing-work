import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseInputText,
  normalizeInputFiles,
  validateJsonlText,
} from '../scripts/validate-input.mjs';

function signal(overrides = {}) {
  return {
    schemaVersion: 'pod-keyword-signal/v1',
    keywordId: 'kw_1',
    keyword: 'nurse shirt',
    aliases: ['nurse shirt'],
    firstSeenAt: '2026-07-23T00:00:00.000Z',
    lastSeenAt: '2026-07-31T00:00:00.000Z',
    sourceSummary: { sourceCount: 1, observationCount: 1, sources: ['etsy-autocomplete'] },
    weekly: [],
    platformSignals: {
      autocomplete: null,
      googleTrends: null,
      etsyMarketplace: null,
      tiktok: null,
      metaAds: null,
    },
    provenance: [{
      observationId: 'obs_1',
      source: 'etsy-autocomplete',
      query: 'nurse',
      sourceUrl: 'https://www.etsy.com/search?q=nurse',
      capturedAt: '2026-07-31T00:00:00.000Z',
    }],
    quality: { completeness: 0.5, warnings: [], hasCanonicalProvenance: true },
    ...overrides,
  };
}

test('reports exact line and field for malformed JSONL', () => {
  const text = `${JSON.stringify(signal())}\n{"schemaVersion":"pod-keyword-signal/v2"}`;
  const result = validateJsonlText(text, 'input.jsonl');
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /input\.jsonl:2/);
  assert.match(result.errors[0], /schemaVersion/);
  assert.match(result.errors[0], /migration/i);
});

test('multiple input files merge duplicate keyword IDs by provenance deterministically', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pod-skill-'));
  const firstPath = join(dir, 'a.jsonl');
  const secondPath = join(dir, 'b.jsonl');
  await writeFile(firstPath, `${JSON.stringify(signal())}\n`);
  await writeFile(secondPath, `${JSON.stringify(signal({
    provenance: [{
      observationId: 'obs_2',
      source: 'google-trends',
      query: 'nurse shirt',
      sourceUrl: 'https://trends.google.com/trends/explore?geo=US&q=nurse%20shirt',
      capturedAt: '2026-07-31T01:00:00.000Z',
    }],
  }))}\n`);

  const first = await normalizeInputFiles([secondPath, firstPath]);
  const second = await normalizeInputFiles([firstPath, secondPath]);
  assert.deepEqual(first.records, second.records);
  assert.equal(first.records.length, 1);
  assert.deepEqual(first.records[0].provenance.map((item) => item.observationId), ['obs_1', 'obs_2']);
  assert.equal(first.manifest.recordCount, 1);
  assert.equal(first.manifest.schemaVersions[0], 'pod-keyword-signal/v1');
  assert.match(first.manifest.sha256, /^[a-f0-9]{64}$/);
});

function v2Signal(overrides = {}) {
  return {
    recordType: 'keyword-signal',
    schemaVersion: 'pod-keyword-signal/v2',
    keywordId: 'kw_v2_1',
    keyword: 'nurse shirt',
    aliases: ['nurse shirt'],
    firstSeenAt: '2026-07-23T00:00:00.000Z',
    lastSeenAt: '2026-07-31T00:00:00.000Z',
    sourceSummary: { sourceCount: 1, observationCount: 1, sources: ['google-autocomplete'] },
    evidenceObservations: [{
      observationId: 'obs_v2_1',
      source: 'google-autocomplete',
      evidenceClass: 'search-language',
      query: 'nurse',
      sourceUrl: 'https://suggestqueries.google.com/complete/search?q=nurse',
      capturedAt: '2026-07-31T00:00:00.000Z',
      geo: 'US',
      geoConfidence: 'explicit',
      metrics: { rank: 1 },
      rawLabels: { suggestion: 'nurse shirt' },
      warnings: [],
    }],
    quality: { completeness: 1, warnings: [], hasCanonicalProvenance: true },
    ...overrides,
  };
}

function v2Header(overrides = {}) {
  return {
    recordType: 'run-header',
    schemaVersion: 'pod-run-header/v2',
    runId: 'run_v2_1',
    extensionVersion: '0.2.0',
    targetMarket: { geo: 'US', locale: 'en-US', currency: 'USD' },
    startedAt: '2026-08-09T00:00:00.000Z',
    endedAt: '2026-08-09T00:10:00.000Z',
    status: 'completed',
    sourceRuns: [{ source: 'google-autocomplete', status: 'success', observationCount: 1 }],
    warningCounts: {},
    ...overrides,
  };
}

test('parses a v2 run header followed by v2 signals', () => {
  const result = parseInputText(
    `${JSON.stringify(v2Header())}\n${JSON.stringify(v2Signal())}\n`,
    'run.ndjson',
  );
  assert.equal(result.ok, true);
  assert.equal(result.header.schemaVersion, 'pod-run-header/v2');
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].evidenceObservations[0].metrics.rank, 1);
});

test('rejects a v2 signal without evidence observations', () => {
  const result = parseInputText(
    `${JSON.stringify(v2Header())}\n${JSON.stringify(v2Signal({ evidenceObservations: undefined }))}\n`,
    'run.ndjson',
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /evidenceObservations/);
});

test('keeps legacy v1 JSONL headerless and valid', () => {
  const result = parseInputText(`${JSON.stringify(signal())}\n`, 'legacy.jsonl');
  assert.equal(result.ok, true);
  assert.equal(result.header, null);
  assert.equal(result.records[0].schemaVersion, 'pod-keyword-signal/v1');
});

test('normalizing a v2 run preserves its run header in the input manifest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pod-skill-v2-'));
  const inputPath = join(dir, 'run.ndjson');
  await writeFile(
    inputPath,
    `${JSON.stringify(v2Header())}\n${JSON.stringify(v2Signal())}\n`,
  );

  const result = await normalizeInputFiles([inputPath]);

  assert.equal(result.records.length, 1);
  assert.equal(result.manifest.runHeaders.length, 1);
  assert.equal(result.manifest.runHeaders[0].runId, 'run_v2_1');
  assert.deepEqual(result.manifest.schemaVersions, ['pod-keyword-signal/v2']);
});
