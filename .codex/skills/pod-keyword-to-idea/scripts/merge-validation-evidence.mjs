import { scoreNicheCandidate } from './niche-scorecard.mjs';

export function mergeValidationEvidence(candidates = [], observations = []) {
  const byCandidate = new Map();
  for (const observation of observations || []) {
    const candidateId = observation?.rawEvidence?.derivedFromCandidateId || observation?.candidateId;
    if (!candidateId) continue;
    const list = byCandidate.get(candidateId) || [];
    list.push(observation);
    byCandidate.set(candidateId, list);
  }
  return (candidates || []).map((candidate) => {
    const validationObservations = (byCandidate.get(candidate.candidateId) || []).sort((left, right) => left.observationId.localeCompare(right.observationId));
    const sourceGroups = [...new Set([...(candidate.sourceGroups || []), ...validationObservations.map((item) => item.sourceGroup).filter(Boolean)])].sort();
    return scoreNicheCandidate({
      ...structuredClone(candidate),
      validationObservationIds: validationObservations.map((item) => item.observationId),
      validationObservations,
      validationSourceGroups: sourceGroups,
      evidenceCompleteness: {
        observationCount: validationObservations.length,
        sourceGroupCount: sourceGroups.length,
        hasMarketplace: sourceGroups.includes('marketplace'),
        hasSearchOrBuyer: sourceGroups.some((group) => ['marketplace', 'search-language', 'search-trend'].includes(group)),
      },
    }, validationObservations);
  });
}
