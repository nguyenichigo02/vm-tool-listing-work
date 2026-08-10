#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { attachRelevanceDecisions } from './classify-relevance.mjs';
import { normalizeInputFiles as validateAndNormalizeInputFiles } from './validate-input.mjs';

export async function normalizeInputFiles(paths) {
  const result = await validateAndNormalizeInputFiles(paths);
  const records = result.records.map((record) => record.keywordId
    ? attachRelevanceDecisions([record])[0]
    : record);
  const observations = records.filter((record) => record.observationId && !record.keywordId);
  const relevanceCounts = {};
  records.forEach((record) => {
    const status = record.relevance.status;
    relevanceCounts[status] = (relevanceCounts[status] || 0) + 1;
  });
  return {
    records,
    observations,
    manifest: { ...result.manifest, relevanceCounts },
  };
}

async function main() {
  const [outputPath, ...inputPaths] = process.argv.slice(2);
  if (!outputPath || !inputPaths.length) {
    throw new TypeError('Usage: normalize-input.mjs <output.jsonl> <signals.jsonl> [more.jsonl...]');
  }
  const result = await normalizeInputFiles(inputPaths);
  const jsonl = result.records.map((record) => JSON.stringify(record)).join('\n');
  await writeFile(outputPath, jsonl ? `${jsonl}\n` : '', 'utf8');
  process.stdout.write(`${JSON.stringify(result.manifest)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
