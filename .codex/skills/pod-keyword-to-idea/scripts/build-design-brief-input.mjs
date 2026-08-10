export const APPROVED_ROUTE_TYPES = Object.freeze([
  'typography-first', 'badge-emblem', 'original-mascot', 'visual-metaphor', 'personalization-experimental',
]);

function phraseOf(observation) {
  return observation?.keywordRaw || observation?.rawEvidence?.displayedSearchLabel || observation?.rawEvidence?.title || observation?.rawEvidence?.label || observation?.query || null;
}

export function buildDesignBriefPackets(candidates = [], observations = []) {
  const byId = new Map((observations || []).map((observation) => [observation.observationId, observation]));
  return (candidates || []).filter((candidate) => candidate.ipDecision === 'clear-for-ideation').map((candidate) => {
    const evidence = (candidate.validationObservationIds || candidate.observationIds || []).map((id) => byId.get(id)).filter(Boolean).map((observation) => ({
      observationId: observation.observationId,
      source: observation.source,
      sourceGroup: observation.sourceGroup || null,
      statement: `Observed ${phraseOf(observation) || 'a source signal'} on ${observation.source}.`,
      rawPhrase: phraseOf(observation),
      capturedAt: observation.capturedAt,
      sourceUrl: observation.sourceUrl,
    }));
    const rawPhrases = [...new Set([
      ...(candidate.rawPhrases || []),
      ...evidence.map((item) => item.rawPhrase).filter(Boolean),
    ])];
    return {
      schemaVersion: 'pod-design-brief-input/v1',
      candidateId: candidate.candidateId,
      theme: candidate.theme,
      lifecycle: candidate.lifecycle,
      expiresAt: candidate.expiresAt || null,
      buyer: candidate.facets?.buyer || 'buyer-review-required',
      wearerOrUser: candidate.facets?.wearerOrUser || 'wearer-review-required',
      useMoment: candidate.podTranslation?.buyerUseMoment || candidate.facets?.occasion || 'use-moment-review-required',
      evidence,
      doNotCopy: rawPhrases,
      caveats: [...new Set(candidate.caveats || [])],
      garmentConstraints: {
        productType: candidate.podTranslation?.productType || 'POD apparel tee',
        printability: candidate.podTranslation?.printability || 'screen-print or DTG friendly',
        placement: 'front or left-chest apparel placement',
      },
      requiredRouteTypes: [...APPROVED_ROUTE_TYPES],
    };
  });
}
