#!/usr/bin/env node
import { inflateSync } from 'node:zlib';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const REQUIRED_DOCS = [
  'research-report.md',
  'idea-shortlist.json',
  'design-brief.md',
  'prompt-pack.json',
  'visual-qa.md',
  'run-manifest.json',
];

function assert(condition, message) {
  if (!condition) throw new TypeError(message);
}

function paeth(left, above, upperLeft) {
  const estimate = left + above - upperLeft;
  const leftDistance = Math.abs(estimate - left);
  const aboveDistance = Math.abs(estimate - above);
  const upperLeftDistance = Math.abs(estimate - upperLeft);
  if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) return left;
  return aboveDistance <= upperLeftDistance ? above : upperLeft;
}

export function inspectPng(buffer, label = '<png>') {
  assert(buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), `${label}: invalid PNG signature`);
  let offset = 8;
  let ihdr = null;
  const idat = [];
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') ihdr = data;
    if (type === 'IDAT') idat.push(data);
    offset += 12 + length;
    if (type === 'IEND') break;
  }
  assert(ihdr?.length === 13, `${label}: missing IHDR`);
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const bitDepth = ihdr[8];
  const colorType = ihdr[9];
  const interlace = ihdr[12];
  assert(width === 4500 && height === 5400, `${label}: expected 4500x5400, received ${width}x${height}`);
  assert(bitDepth === 8 && colorType === 6 && interlace === 0, `${label}: expected non-interlaced 8-bit RGBA PNG`);
  const bytesPerPixel = 4;
  const rowBytes = width * bytesPerPixel;
  const inflated = inflateSync(Buffer.concat(idat));
  assert(inflated.length === (rowBytes + 1) * height, `${label}: unexpected decompressed byte length`);
  let previous = Buffer.alloc(rowBytes);
  let alphaMin = 255;
  let alphaMax = 0;
  for (let row = 0; row < height; row += 1) {
    const sourceOffset = row * (rowBytes + 1);
    const filter = inflated[sourceOffset];
    const source = inflated.subarray(sourceOffset + 1, sourceOffset + 1 + rowBytes);
    const current = Buffer.allocUnsafe(rowBytes);
    for (let index = 0; index < rowBytes; index += 1) {
      const raw = source[index];
      const left = index >= bytesPerPixel ? current[index - bytesPerPixel] : 0;
      const above = previous[index] || 0;
      const upperLeft = index >= bytesPerPixel ? previous[index - bytesPerPixel] : 0;
      if (filter === 0) current[index] = raw;
      else if (filter === 1) current[index] = (raw + left) & 255;
      else if (filter === 2) current[index] = (raw + above) & 255;
      else if (filter === 3) current[index] = (raw + Math.floor((left + above) / 2)) & 255;
      else if (filter === 4) current[index] = (raw + paeth(left, above, upperLeft)) & 255;
      else throw new TypeError(`${label}: unsupported PNG filter ${filter}`);
    }
    for (let index = 3; index < rowBytes; index += 4) {
      alphaMin = Math.min(alphaMin, current[index]);
      alphaMax = Math.max(alphaMax, current[index]);
    }
    previous = current;
  }
  assert(alphaMin === 0, `${label}: no fully transparent pixels found`);
  assert(alphaMax === 255, `${label}: no fully opaque pixels found`);
  return { width, height, bitDepth, colorType: 'rgba', alphaMin, alphaMax };
}

async function exists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function validateManifest(manifest) {
  assert(manifest?.schemaVersion === 'pod-idea-to-design-run/v1', 'run-manifest.json: invalid schemaVersion');
  assert(typeof manifest.runId === 'string' && manifest.runId, 'run-manifest.json: runId is required');
  assert(Number.isFinite(Date.parse(manifest.generatedAt)), 'run-manifest.json: generatedAt must be ISO timestamp');
  assert(['complete', 'blocked'].includes(manifest.status), 'run-manifest.json: status must be complete or blocked');
  assert(['universal', 'light-dark-pair', 'none'].includes(manifest.imageMode), 'run-manifest.json: invalid imageMode');
  assert(Array.isArray(manifest.productionFiles), 'run-manifest.json: productionFiles must be an array');
  if (manifest.status === 'blocked') {
    assert(manifest.imageMode === 'none', 'blocked run must use imageMode none');
    assert(manifest.productionFiles.length === 0, 'blocked run must not contain production files');
    assert(manifest.selectedConceptId === null, 'blocked run must not select a concept');
    assert(manifest.qaVerdict === 'NOT_RUN', 'blocked run qaVerdict must be NOT_RUN');
  } else if (manifest.imageMode === 'universal') {
    assert(JSON.stringify(manifest.productionFiles) === JSON.stringify(['design-universal.png']), 'universal run must declare only design-universal.png');
    assert(manifest.selectedConceptId, 'complete run must select a concept');
    assert(manifest.qaVerdict === 'PASS', 'complete run qaVerdict must be PASS');
  } else if (manifest.imageMode === 'light-dark-pair') {
    assert(JSON.stringify([...manifest.productionFiles].sort()) === JSON.stringify(['design-dark.png', 'design-light.png']), 'pair run must declare design-dark.png and design-light.png');
    assert(manifest.selectedConceptId, 'complete run must select a concept');
    assert(manifest.qaVerdict === 'PASS', 'complete run qaVerdict must be PASS');
  } else {
    throw new TypeError('complete run cannot use imageMode none');
  }
}

export async function validateRun(runDir) {
  for (const name of REQUIRED_DOCS) assert(await exists(join(runDir, name)), `${name}: required file is missing`);
  const manifest = JSON.parse(await readFile(join(runDir, 'run-manifest.json'), 'utf8'));
  const shortlist = JSON.parse(await readFile(join(runDir, 'idea-shortlist.json'), 'utf8'));
  const prompts = JSON.parse(await readFile(join(runDir, 'prompt-pack.json'), 'utf8'));
  validateManifest(manifest);
  assert(Array.isArray(shortlist.ideas) && shortlist.ideas.length > 0, 'idea-shortlist.json: ideas must be non-empty');
  assert(shortlist.selectedConceptId === manifest.selectedConceptId, 'idea shortlist selection must match manifest');
  assert(prompts.selectedConceptId === manifest.selectedConceptId, 'prompt selection must match manifest');
  assert(prompts.imageMode === manifest.imageMode, 'prompt imageMode must match manifest');
  const research = await readFile(join(runDir, 'research-report.md'), 'utf8');
  assert(/^## Observed$/m.test(research), 'research-report.md: missing Observed section');
  assert(/^## Inference$/m.test(research), 'research-report.md: missing Inference section');
  assert(/^## Recommendation$/m.test(research), 'research-report.md: missing Recommendation section');
  const brief = await readFile(join(runDir, 'design-brief.md'), 'utf8');
  assert(/^## Image mode decision$/m.test(brief), 'design-brief.md: missing Image mode decision section');
  const qa = await readFile(join(runDir, 'visual-qa.md'), 'utf8');
  assert(new RegExp(`Verdict:\\s*${manifest.qaVerdict}`, 'i').test(qa), 'visual-qa.md: verdict does not match manifest');
  const imageMetadata = {};
  for (const name of manifest.productionFiles) {
    assert(await exists(join(runDir, name)), `${name}: declared production file is missing`);
    imageMetadata[name] = inspectPng(await readFile(join(runDir, name)), name);
  }
  const topLevel = await readdir(runDir);
  const undeclared = topLevel.filter((name) => /^design-(?:universal|dark|light)\.png$/.test(name) && !manifest.productionFiles.includes(name));
  assert(undeclared.length === 0, `undeclared production images: ${undeclared.join(', ')}`);
  return { runDir: basename(runDir), status: manifest.status, imageMode: manifest.imageMode, productionFiles: imageMetadata, ok: true };
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (import.meta.url === invokedPath) {
  const runDir = process.argv[2];
  if (!runDir) {
    process.stderr.write('Usage: node validate-run.mjs <run-directory>\n');
    process.exitCode = 2;
  } else {
    validateRun(runDir).then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)).catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
  }
}

