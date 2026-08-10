const FORBIDDEN_KEYS = new Set(['spend', 'targeting', 'roas', 'revenue', 'margin', 'profit']);

function pickAllowed(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(pickAllowed);
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !FORBIDDEN_KEYS.has(key.toLowerCase()))
    .map(([key, item]) => [key, pickAllowed(item)]));
}

export function attachCompetitorEvidence(opportunities = [], report = null) {
  if (!report) return structuredClone(opportunities);
  const allowed = pickAllowed({
    creativeFamilies: report.creativeFamilies || [],
    offers: report.offers || [],
    formats: report.formats || [],
    destinations: report.destinations || [],
    longevityNotes: report.longevityNotes || [],
    observationIds: report.observationIds || [],
  });
  return (opportunities || []).map((opportunity) => ({
    ...structuredClone(opportunity),
    competitorEvidence: allowed,
  }));
}
