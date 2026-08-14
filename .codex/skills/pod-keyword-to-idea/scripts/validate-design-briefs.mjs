import { validateDesignOpportunity } from './discovery-contracts.mjs';

const PROTECTED_RE = /\b(disney|marvel|pokemon|star wars|barbie|harry potter|taylor swift|aew(?:\s*dynamite)?|nfl|nba|mlb|nhl|nike|adidas|song lyric|official merch)\b/i;

function normalized(value) { return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim(); }
function allRouteText(route) { return Object.values(route || {}).filter((value) => typeof value === 'string').join(' '); }

export function validateDesignOpportunities(opportunities = [], packets = []) {
  const packetByCandidate = new Map((packets || []).map((packet) => [packet.candidateId, packet]));
  const errors = [];
  const validated = (opportunities || []).map((opportunity) => {
    const packet = packetByCandidate.get(opportunity.candidateId);
    if (!packet) { errors.push(`${opportunity.opportunityId || 'opportunity'} has no evidence packet`); return opportunity; }
    const contract = validateDesignOpportunity(opportunity);
    if (!contract.ok) errors.push(`${opportunity.opportunityId || 'opportunity'}: ${contract.errors.join('; ')}`);
    const packetIds = new Set(packet.evidence.map((item) => item.observationId));
    for (const id of opportunity.observationIds || []) if (!packetIds.has(id)) errors.push(`${opportunity.opportunityId}: unknown observationId ${id}`);
    const forbidden = packet.doNotCopy.map(normalized).filter(Boolean);
    for (const route of opportunity.routes || []) {
      const routeText = normalized(allRouteText(route));
      if (PROTECTED_RE.test(allRouteText(route))) errors.push(`${opportunity.opportunityId}: protected reference in route ${route.type}`);
      for (const phrase of forbidden) if (phrase.length >= 4 && (routeText.includes(phrase) || phrase.includes(routeText))) errors.push(`${opportunity.opportunityId}: route ${route.type} copies source phrase`);
    }
    return opportunity;
  });
  if (errors.length) throw new TypeError(`Invalid design opportunities: ${errors.join('; ')}`);
  return validated;
}
