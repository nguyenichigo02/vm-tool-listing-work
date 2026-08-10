import { createHash } from 'node:crypto';

function hash(value) { return createHash('sha256').update(String(value)).digest('hex').slice(0, 12); }
function required(value, label) { if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} is required`); return value; }

export function buildCanonicalPrompt(route = {}) {
  const premise = required(route.premise, 'route.premise');
  const compositionMechanic = required(route.compositionMechanic, 'route.compositionMechanic');
  return {
    schemaVersion: 'pod-canonical-prompt/v1',
    compositionId: `composition_${hash(compositionMechanic)}`,
    designText: route.hook ?? null,
    subject: premise,
    composition: compositionMechanic,
    hierarchy: required(route.hierarchy, 'route.hierarchy'),
    typography: required(route.typography, 'route.typography'),
    illustrationDirection: required(route.assetDirection, 'route.assetDirection'),
    printMethod: route.printMethod || 'DTG or screen print on POD apparel',
    transparentBackground: true,
    garmentPlacement: required(route.garmentPlacement, 'route.garmentPlacement'),
    paletteTokens: route.paletteTokens || { inkPrimary: 'dark neutral', inkSecondary: 'warm neutral', accent: 'single restrained accent' },
    forbiddenElements: [...new Set([...(route.forbiddenElements || []), 'named brands', 'protected characters', 'copied slogans', 'marketplace artwork'])],
    provenanceWarnings: [...new Set(route.provenanceWarnings || [])],
  };
}

export function adaptPrompt(canonical, model) {
  if (!canonical?.compositionId || !canonical.designText && canonical.designText !== null) throw new TypeError('canonical prompt is incomplete');
  const allowed = new Set(['chatgpt-image', 'ideogram', 'midjourney']);
  if (!allowed.has(model)) throw new TypeError(`Unsupported prompt model: ${model}`);
  const sections = {
    'chatgpt-image': ['Create a transparent-background POD apparel graphic.', `Subject: ${canonical.subject}`, `Composition: ${canonical.composition}`, `Hierarchy: ${canonical.hierarchy}`, `Typography: ${canonical.typography}`, `Asset direction: ${canonical.illustrationDirection}`, `Placement: ${canonical.garmentPlacement}`],
    ideogram: ['POD apparel graphic, transparent background', `TEXT RENDERING: ${canonical.designText || 'no exact text'}`, `LAYOUT: ${canonical.composition}`, `HIERARCHY: ${canonical.hierarchy}`, `TYPE: ${canonical.typography}`, `ART: ${canonical.illustrationDirection}`],
    midjourney: ['POD apparel graphic', canonical.subject, canonical.composition, canonical.hierarchy, canonical.typography, canonical.illustrationDirection, '--ar 1:1 --style raw'],
  };
  return {
    model,
    compositionId: canonical.compositionId,
    designText: canonical.designText,
    forbiddenElements: [...canonical.forbiddenElements],
    prompt: sections[model].join('; '),
  };
}
