#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import {
  validateDiscoveryRecord,
  validateEnrichedHeader,
  validateEnrichedObservation,
} from './discovery-contracts.mjs';

const SCHEMA_VERSION = 'pod-keyword-signal/v1';
const V2_SIGNAL_SCHEMA_VERSION = 'pod-keyword-signal/v2';
const V2_HEADER_SCHEMA_VERSION = 'pod-run-header/v2';
const DISCOVERY_RUN_SCHEMA_VERSION = 'pod-discovery-run/v1';
const ENRICHED_RUN_SCHEMA_VERSION = 'pod-enriched-run/v1';

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validateSignal(record) {
  const errors = [];
  if (!isObject(record)) return ['record must be an object'];
  if (record.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${SCHEMA_VERSION}; run an explicit migration for other versions`);
  }
  if (typeof record.keywordId !== 'string' || !record.keywordId) errors.push('keywordId is required');
  if (typeof record.keyword !== 'string' || !record.keyword) errors.push('keyword is required');
  if (!Array.isArray(record.aliases)) errors.push('aliases must be an array');
  if (!Number.isFinite(Date.parse(record.firstSeenAt))) errors.push('firstSeenAt must be an ISO timestamp');
  if (!Number.isFinite(Date.parse(record.lastSeenAt))) errors.push('lastSeenAt must be an ISO timestamp');
  if (!isObject(record.sourceSummary)) errors.push('sourceSummary must be an object');
  if (!Array.isArray(record.weekly)) errors.push('weekly must be an array');
  if (!isObject(record.platformSignals)) errors.push('platformSignals must be an object');
  if (!Array.isArray(record.provenance) || !record.provenance.length) {
    errors.push('provenance must contain at least one entry');
  } else {
    record.provenance.forEach((item, index) => {
      if (!item?.observationId) errors.push(`provenance[${index}].observationId is required`);
      if (!item?.source) errors.push(`provenance[${index}].source is required`);
      if (!item?.sourceUrl) errors.push(`provenance[${index}].sourceUrl is required`);
      if (!Number.isFinite(Date.parse(item?.capturedAt))) {
        errors.push(`provenance[${index}].capturedAt must be an ISO timestamp`);
      }
    });
  }
  if (!isObject(record.quality) || !Array.isArray(record.quality?.warnings)) {
    errors.push('quality.warnings must be an array');
  }
  return errors;
}

function validateV2Header(record) {
  const errors = [];
  if (!isObject(record)) return ['record must be an object'];
  if (record.recordType !== 'run-header') errors.push('recordType must be run-header');
  if (record.schemaVersion !== V2_HEADER_SCHEMA_VERSION) errors.push(`schemaVersion must be ${V2_HEADER_SCHEMA_VERSION}`);
  if (!record.runId) errors.push('runId is required');
  if (!record.extensionVersion) errors.push('extensionVersion is required');
  if (record.targetMarket?.geo !== 'US') errors.push('targetMarket.geo must be US');
  if (record.targetMarket?.locale !== 'en-US') errors.push('targetMarket.locale must be en-US');
  if (record.targetMarket?.currency !== 'USD') errors.push('targetMarket.currency must be USD');
  if (!Number.isFinite(Date.parse(record.startedAt))) errors.push('startedAt must be an ISO timestamp');
  if (record.endedAt !== null && !Number.isFinite(Date.parse(record.endedAt))) errors.push('endedAt must be an ISO timestamp or null');
  if (!Array.isArray(record.sourceRuns)) errors.push('sourceRuns must be an array');
  if (!isObject(record.warningCounts)) errors.push('warningCounts must be an object');
  return errors;
}

function validateV2Signal(record) {
  const errors = [];
  if (!isObject(record)) return ['record must be an object'];
  if (record.recordType !== 'keyword-signal') errors.push('recordType must be keyword-signal');
  if (record.schemaVersion !== V2_SIGNAL_SCHEMA_VERSION) errors.push(`schemaVersion must be ${V2_SIGNAL_SCHEMA_VERSION}`);
  if (typeof record.keywordId !== 'string' || !record.keywordId) errors.push('keywordId is required');
  if (typeof record.keyword !== 'string' || !record.keyword) errors.push('keyword is required');
  if (!Array.isArray(record.aliases)) errors.push('aliases must be an array');
  if (!Number.isFinite(Date.parse(record.firstSeenAt))) errors.push('firstSeenAt must be an ISO timestamp');
  if (!Number.isFinite(Date.parse(record.lastSeenAt))) errors.push('lastSeenAt must be an ISO timestamp');
  if (!isObject(record.sourceSummary)) errors.push('sourceSummary must be an object');
  if (!Array.isArray(record.evidenceObservations) || !record.evidenceObservations.length) {
    errors.push('evidenceObservations must contain at least one entry');
  } else record.evidenceObservations.forEach((item, index) => {
    if (!item?.observationId) errors.push(`evidenceObservations[${index}].observationId is required`);
    if (!item?.source) errors.push(`evidenceObservations[${index}].source is required`);
    if (!item?.evidenceClass) errors.push(`evidenceObservations[${index}].evidenceClass is required`);
    if (!item?.sourceUrl) errors.push(`evidenceObservations[${index}].sourceUrl is required`);
    if (!Number.isFinite(Date.parse(item?.capturedAt))) errors.push(`evidenceObservations[${index}].capturedAt must be an ISO timestamp`);
    if (!isObject(item?.metrics)) errors.push(`evidenceObservations[${index}].metrics must be an object`);
    if (!isObject(item?.rawLabels)) errors.push(`evidenceObservations[${index}].rawLabels must be an object`);
    if (!Array.isArray(item?.warnings)) errors.push(`evidenceObservations[${index}].warnings must be an array`);
  });
  if (!isObject(record.quality) || !Array.isArray(record.quality?.warnings)) errors.push('quality.warnings must be an array');
  return errors;
}

export function parseInputText(text, label = '<input>') {
  const records = [];
  const errors = [];
  let header = null;
  const discoveryHeaders = [];
  const enrichedHeaders = [];
  let sawV2 = false;
  let sawDiscovery = false;
  let sawEnriched = false;
  String(text || '').split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      errors.push(`${label}:${index + 1}: invalid JSON: ${error.message}`);
      return;
    }
    let recordErrors;
    if (record?.schemaVersion === DISCOVERY_RUN_SCHEMA_VERSION) {
      sawDiscovery = true;
      recordErrors = validateDiscoveryRecord(record).errors;
      if (record.recordType === 'run-header' && recordErrors.length === 0) {
        if (discoveryHeaders.length) errors.push(`${label}:${index + 1}: only one discovery run header is allowed`);
        else discoveryHeaders.push(record);
      }
    } else if (record?.schemaVersion === ENRICHED_RUN_SCHEMA_VERSION) {
      sawEnriched = true;
      recordErrors = validateEnrichedHeader(record).errors;
      if (record.recordType === 'run-header' && recordErrors.length === 0) {
        if (enrichedHeaders.length) errors.push(`${label}:${index + 1}: only one enriched run header is allowed`);
        else enrichedHeaders.push(record);
      }
    } else if (sawEnriched && record?.mode === 'validation') {
      recordErrors = validateEnrichedObservation(record).errors;
    } else if (sawDiscovery && record?.mode === 'discovery') {
      recordErrors = validateDiscoveryRecord(record).errors;
    } else {
      recordErrors = record?.recordType === 'run-header'
        ? validateV2Header(record)
        : record?.recordType === 'keyword-signal'
          ? validateV2Signal(record)
          : validateSignal(record);
    }
    if (recordErrors.length) {
      recordErrors.forEach((error) => errors.push(`${label}:${index + 1}: ${error}`));
      return;
    }
    if (record.schemaVersion === DISCOVERY_RUN_SCHEMA_VERSION || record.schemaVersion === ENRICHED_RUN_SCHEMA_VERSION) {
      if (record.recordType !== 'run-header') records.push(record);
    } else if (record.schemaVersion === V2_HEADER_SCHEMA_VERSION) {
      if (header) errors.push(`${label}:${index + 1}: only one v2 run header is allowed`);
      else header = record;
      sawV2 = true;
    } else {
      if (record.schemaVersion === V2_SIGNAL_SCHEMA_VERSION) sawV2 = true;
      records.push(record);
    }
  });
  if (sawV2 && !header) errors.push(`${label}: v2 input requires a pod-run-header/v2 record`);
  if (sawDiscovery && !discoveryHeaders.length) errors.push(`${label}: discovery input requires a pod-discovery-run/v1 run header`);
  if (sawEnriched && !enrichedHeaders.length) errors.push(`${label}: enriched input requires a pod-enriched-run/v1 run header`);
  return {
    ok: errors.length === 0,
    header: header || discoveryHeaders[0] || enrichedHeaders[0] || null,
    headers: { v2: header, discovery: discoveryHeaders[0] || null, enriched: enrichedHeaders[0] || null },
    records,
    errors,
  };
}

export function validateJsonlText(text, label = '<input>') {
  const result = parseInputText(text, label);
  return { ok: result.ok, records: result.records, errors: result.errors, header: result.header, headers: result.headers };
}

function mergeSignals(left, right) {
  const provenance = new Map();
  [...left.provenance, ...right.provenance].forEach((item) => provenance.set(item.observationId, item));
  const aliases = [...new Set([...left.aliases, ...right.aliases])].sort();
  const warnings = [...new Set([
    ...(left.quality?.warnings || []),
    ...(right.quality?.warnings || []),
  ])].sort();
  const sources = [...new Set([
    ...(left.sourceSummary?.sources || []),
    ...(right.sourceSummary?.sources || []),
  ])].sort();
  const orderedProvenance = [...provenance.values()]
    .sort((a, b) => a.observationId.localeCompare(b.observationId));

  return {
    ...left,
    aliases,
    firstSeenAt: left.firstSeenAt < right.firstSeenAt ? left.firstSeenAt : right.firstSeenAt,
    lastSeenAt: left.lastSeenAt > right.lastSeenAt ? left.lastSeenAt : right.lastSeenAt,
    sourceSummary: {
      sourceCount: sources.length,
      observationCount: orderedProvenance.length,
      sources,
    },
    weekly: [...new Map(
      [...left.weekly, ...right.weekly]
        .sort((a, b) => a.week.localeCompare(b.week))
        .map((week) => [week.week, week]),
    ).values()],
    platformSignals: Object.fromEntries(
      Object.keys(left.platformSignals).sort().map((key) => [
        key,
        right.platformSignals[key] ?? left.platformSignals[key] ?? null,
      ]),
    ),
    provenance: orderedProvenance,
    quality: {
      completeness: Math.max(left.quality?.completeness || 0, right.quality?.completeness || 0),
      warnings,
      hasCanonicalProvenance:
        !!left.quality?.hasCanonicalProvenance || !!right.quality?.hasCanonicalProvenance,
    },
  };
}

export async function normalizeInputFiles(paths) {
  const orderedPaths = [...new Set(paths)].sort();
  const contents = await Promise.all(orderedPaths.map(async (path) => ({
    path,
    text: await readFile(path, 'utf8'),
  })));
  const errors = [];
  const merged = new Map();
  const runHeaders = [];
  const discoveryHeaders = [];
  const enrichedHeaders = [];
  for (const input of contents) {
    const result = validateJsonlText(input.text, input.path);
    errors.push(...result.errors);
    if (result.header) runHeaders.push(result.header);
    if (result.headers?.discovery) discoveryHeaders.push(result.headers.discovery);
    if (result.headers?.enriched) enrichedHeaders.push(result.headers.enriched);
    for (const record of result.records) {
      const key = record.keywordId || `observation:${record.observationId}`;
      const current = merged.get(key);
      merged.set(key, current && record.keywordId ? mergeSignals(current, record) : (current && record.observationId ? current : record));
    }
  }
  if (errors.length) throw new TypeError(errors.join('\n'));

  const records = [...merged.values()].sort((a, b) => (a.keywordId || a.observationId || '').localeCompare(b.keywordId || b.observationId || ''));
  const hash = createHash('sha256');
  contents.forEach((input) => hash.update(input.text).update('\u001e'));
  return {
    records,
    manifest: {
      sha256: hash.digest('hex'),
      recordCount: records.length,
      inputFileCount: contents.length,
      schemaVersions: [...new Set(records.map((record) => record.schemaVersion))].sort(),
      runHeaders: runHeaders.sort((left, right) => left.runId.localeCompare(right.runId)),
      discoveryHeaders: discoveryHeaders.sort((left, right) => left.runId.localeCompare(right.runId)),
      enrichedHeaders: enrichedHeaders.sort((left, right) => left.runId.localeCompare(right.runId)),
    },
  };
}

async function main() {
  const paths = process.argv.slice(2);
  if (!paths.length) throw new TypeError('Usage: validate-input.mjs <signals.jsonl> [more.jsonl...]');
  const output = await normalizeInputFiles(paths);
  process.stdout.write(`${JSON.stringify(output.manifest, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
