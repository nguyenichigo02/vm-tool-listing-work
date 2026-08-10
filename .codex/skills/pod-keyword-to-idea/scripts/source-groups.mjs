const SOURCE_TO_GROUP = Object.freeze({
  'google-trends': 'search-trend', 'google-autocomplete': 'search-language', 'etsy-autocomplete': 'marketplace', 'etsy-marketplace': 'marketplace',
  reddit: 'community', tiktok: 'social-video', x: 'cultural-velocity', pinterest: 'visual-aesthetic', youtube: 'creator-video',
});

export function sourceGroupForObservation(observation) {
  return observation?.sourceGroup || SOURCE_TO_GROUP[observation?.source] || null;
}

export function independentSourceGroups(observations = []) {
  return [...new Set(observations.map(sourceGroupForObservation).filter(Boolean))].sort();
}

export const SOURCE_GROUP_POLICY = Object.freeze({
  'search-trend': 'search language and trend direction',
  'search-language': 'autocomplete language only',
  marketplace: 'buyer and marketplace validation',
  community: 'discussion language and use moments',
  'social-video': 'social attention and creator language',
  'cultural-velocity': 'cultural velocity; not purchase intent',
  'visual-aesthetic': 'visual/aesthetic language; not purchase intent',
  'creator-video': 'creator/video attention; not purchase intent',
});
