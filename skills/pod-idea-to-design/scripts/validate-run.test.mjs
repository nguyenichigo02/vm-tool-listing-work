import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';

import { validateRun } from './validate-run.mjs';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function makeTransparentPng() {
  const width = 4500;
  const height = 5400;
  const row = Buffer.alloc(width * 4 + 1);
  row[row.length - 1] = 255;
  const raw = Buffer.alloc(row.length * height);
  for (let index = 0; index < height; index += 1) row.copy(raw, index * row.length);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function writeFixture(mode) {
  const dir = await mkdtemp(join(tmpdir(), `pod-design-${mode}-`));
  await mkdir(join(dir, 'previews'));
  const selectedConceptId = 'concept_01';
  const productionFiles = mode === 'universal' ? ['design-universal.png'] : ['design-dark.png', 'design-light.png'];
  const docs = {
    'research-report.md': '# Research\n\n## Observed\n\nObserved.\n\n## Inference\n\nInferred.\n\n## Recommendation\n\nRecommended.\n',
    'design-brief.md': '# Brief\n\n## Image mode decision\n\nDecision.\n',
    'visual-qa.md': '# QA\n\nVerdict: PASS\n',
    'idea-shortlist.json': `${JSON.stringify({ selectedConceptId, ideas: [{ conceptId: selectedConceptId }] }, null, 2)}\n`,
    'prompt-pack.json': `${JSON.stringify({ selectedConceptId, imageMode: mode, canonicalPrompt: 'locked prompt', adapters: {} }, null, 2)}\n`,
    'run-manifest.json': `${JSON.stringify({ schemaVersion: 'pod-idea-to-design-run/v1', runId: `test-${mode}`, generatedAt: '2026-08-19T12:00:00.000Z', targetMarket: { geo: 'US', locale: 'en-US', currency: 'USD' }, status: 'complete', researchVerdict: 'proceed-as-hypothesis', selectedConceptId, imageMode: mode, productionFiles, sourceUrls: [], warnings: [], qaVerdict: 'PASS' }, null, 2)}\n`,
  };
  await Promise.all(Object.entries(docs).map(([name, content]) => writeFile(join(dir, name), content)));
  const png = makeTransparentPng();
  await Promise.all(productionFiles.map((name) => writeFile(join(dir, name), png)));
  return dir;
}

test('validates one universal production design', async () => {
  const result = await validateRun(await writeFixture('universal'));
  assert.equal(result.imageMode, 'universal');
  assert.deepEqual(Object.keys(result.productionFiles), ['design-universal.png']);
});

test('validates a composition-locked light/dark file contract', async () => {
  const result = await validateRun(await writeFixture('light-dark-pair'));
  assert.equal(result.imageMode, 'light-dark-pair');
  assert.deepEqual(Object.keys(result.productionFiles).sort(), ['design-dark.png', 'design-light.png']);
});

