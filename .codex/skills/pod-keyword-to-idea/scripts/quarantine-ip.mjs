const WATCHLIST_RE = /\b(disney|marvel|pokemon|star wars|barbie|harry potter|taylor swift|beyonce|aew(?:\s*dynamite)?|nfl|nba|mlb|nhl|nike|adidas|super bowl|olympics|world cup|trump|biden|maga|democrat|republican)\b/i;
const COPIED_RE = /\b(exact copy|copy this|replicate|same artwork|official merch|use the logo|song lyric|copied slogan)\b/i;

export function decideIpQuarantine(candidate = {}) {
  const text = [candidate.theme, ...(candidate.rawPhrases || []), candidate.facets?.audience, candidate.facets?.occasion, ...(candidate.ipReasons || [])].filter(Boolean).join(' ');
  const reasons = [];
  if (COPIED_RE.test(text)) reasons.push('explicit-copy-or-official-merch signal');
  if (WATCHLIST_RE.test(text)) reasons.push('named franchise, celebrity, league, team, song, or political campaign signal');
  let ipDecision = 'clear-for-ideation';
  if (COPIED_RE.test(text)) ipDecision = 'blocked';
  else if (WATCHLIST_RE.test(text)) ipDecision = 'watchlist';
  else if (candidate.ipDecision === 'review') ipDecision = 'review';
  return {
    ipDecision,
    reasons: reasons.length ? reasons : ['no preliminary protected-reference match'],
    caveats: ['automated-search-is-not-legal-clearance'],
  };
}

export const IP_SCREEN_POLICY = 'preliminary screening only; automated-search-is-not-legal-clearance';
