function numericMetricKeys(observation) {
  return Object.entries(observation?.metrics || {})
    .filter(([, value]) => Number.isFinite(value))
    .map(([key]) => key)
    .sort();
}

export function comparableSnapshots(left, right) {
  if (!left || !right) return false;
  return left.source === right.source
    && (left.query ?? null) === (right.query ?? null)
    && (left.geo ?? null) === (right.geo ?? null)
    && (left.locale ?? null) === (right.locale ?? null)
    && left.evidenceClass === right.evidenceClass
    && JSON.stringify(numericMetricKeys(left)) === JSON.stringify(numericMetricKeys(right));
}

function sourceEvidenceClass(source) {
  if (/google-autocomplete/i.test(source)) return 'search-language';
  if (/etsy-autocomplete/i.test(source)) return 'marketplace-language';
  if (/etsy-marketplace/i.test(source)) return 'marketplace';
  if (/google-trends/i.test(source)) return 'trend-recency';
  if (/reddit/i.test(source)) return 'community-language';
  if (/tiktok/i.test(source)) return 'social-attention';
  if (/^x$|x-/i.test(source)) return 'cultural-velocity';
  return 'unknown';
}

function legacyObservations(signal) {
  const provenance = (signal.provenance || []).map((item) => {
    let metrics = {};
    let rawLabels = {};
    if (sourceEvidenceClass(item.source) === 'trend-recency' && signal.platformSignals?.googleTrends) {
      const trends = signal.platformSignals.googleTrends;
      metrics = { latest: trends.latest ?? null, momentum: trends.momentum ?? null };
      rawLabels = { timeRange: trends.timeRange || null };
    }
    if (sourceEvidenceClass(item.source) === 'social-attention') {
      const social = (signal.platformSignals?.tiktok || []).find((entry) =>
        !entry.sourceType || entry.sourceType === item.source) || signal.platformSignals?.tiktok?.[0];
      if (social) metrics = { ...(social.metrics || {}) };
    }
    return {
      ...item,
      evidenceClass: sourceEvidenceClass(item.source),
      geo: null,
      geoConfidence: 'unknown',
      metrics,
      rawLabels,
      warnings: ['legacy-v1-observation'],
    };
  });

  const marketplace = signal.platformSignals?.etsyMarketplace;
  if (marketplace && !provenance.some((item) => item.evidenceClass === 'marketplace')) {
    const competition = marketplace.competition || {};
    const etsySource = provenance.find((item) => /^etsy-/i.test(item.source));
    provenance.push({
      observationId: `legacy_${signal.keywordId}_etsy_marketplace`,
      source: 'etsy-marketplace',
      evidenceClass: 'marketplace',
      query: signal.keyword,
      sourceUrl: etsySource?.sourceUrl || `https://www.etsy.com/search?q=${encodeURIComponent(signal.keyword)}`,
      capturedAt: etsySource?.capturedAt || signal.lastSeenAt,
      geo: null,
      geoConfidence: 'unknown',
      metrics: {
        listings: competition.value ?? marketplace.listings ?? null,
        isLowerBound: competition.isLowerBound === true,
      },
      rawLabels: { listingCount: competition.rawText || null },
      warnings: ['legacy-v1-platform-signal', ...(competition.isLowerBound ? ['competition-value-is-lower-bound'] : [])],
    });
  }
  return provenance;
}

function observationsFor(cluster, signalById) {
  return (cluster.memberKeywordIds || []).flatMap((keywordId) => {
    const signal = signalById instanceof Map ? signalById.get(keywordId) : signalById?.[keywordId];
    if (!signal) return [];
    return signal.evidenceObservations?.length ? signal.evidenceObservations : legacyObservations(signal);
  });
}

function confidenceFor(observations) {
  if (!observations.length) return 'low';
  if (observations.every((item) => ['explicit', 'page'].includes(item.geoConfidence))) return 'high';
  return 'medium';
}

function dimension(observations, {
  classes,
  valueKeys = [],
  reasons,
  caveats = [],
  temporal = false,
}) {
  const matching = observations.filter((item) => classes.includes(item.evidenceClass));
  if (!matching.length) {
    return {
      state: 'missing',
      confidence: 'low',
      value: null,
      observationIds: [],
      reasons: ['no matching observations'],
      caveats: [],
    };
  }
  const ordered = [...matching].sort((left, right) => left.capturedAt.localeCompare(right.capturedAt));
  let value = null;
  for (let index = ordered.length - 1; index >= 0 && value === null; index -= 1) {
    for (const key of valueKeys) {
      if (Number.isFinite(ordered[index].metrics?.[key])) {
        value = ordered[index].metrics[key];
        break;
      }
    }
  }
  const dimensionCaveats = [...caveats];
  if (temporal) {
    const hasComparableHistory = ordered.some((left, leftIndex) =>
      ordered.slice(leftIndex + 1).some((right) => comparableSnapshots(left, right)));
    if (!hasComparableHistory) dimensionCaveats.push('insufficient-history');
  }
  return {
    state: 'supported',
    confidence: confidenceFor(ordered),
    value,
    observationIds: [...new Set(ordered.map((item) => item.observationId))].sort(),
    reasons: [reasons],
    caveats: [...new Set(dimensionCaveats)].sort(),
  };
}

export function deriveEvidenceVector(cluster, signalById) {
  const observations = observationsFor(cluster, signalById);
  const marketplace = observations.filter((item) => item.evidenceClass === 'marketplace');
  const lowerBound = marketplace.some((item) => item.metrics?.isLowerBound === true
    || Object.values(item.rawLabels || {}).some((value) => typeof value === 'string' && /\+/.test(value)));
  const podFitSupported = !!cluster.facets?.audience && !!cluster.facets?.buyer && !!cluster.facets?.product;

  return {
    searchLanguage: dimension(observations, {
      classes: ['search-language', 'marketplace-language'],
      reasons: 'Observed search or marketplace suggestion language.',
      caveats: ['suggestion-rank-is-not-search-volume'],
    }),
    trendDirection: dimension(observations, {
      classes: ['trend-recency'],
      valueKeys: ['momentum', 'latest'],
      reasons: 'Observed relative Google Trends evidence.',
      caveats: ['google-trends-values-are-relative'],
      temporal: true,
    }),
    discussionDepth: dimension(observations, {
      classes: ['community-language'],
      valueKeys: ['commentCount', 'contentCount'],
      reasons: 'Observed community discussion evidence.',
      caveats: ['discussion-is-not-purchase-intent'],
      temporal: true,
    }),
    socialAttention: dimension(observations, {
      classes: ['social-attention'],
      valueKeys: ['views', 'posts', 'displayedVolume'],
      reasons: 'Observed TikTok social-attention evidence.',
      caveats: ['social-attention-is-not-purchase-intent'],
      temporal: true,
    }),
    culturalVelocity: dimension(observations, {
      classes: ['cultural-velocity'],
      valueKeys: ['displayedVolume', 'postCount', 'rank'],
      reasons: 'Observed X cultural-velocity evidence.',
      caveats: ['cultural-velocity-is-not-purchase-intent'],
      temporal: true,
    }),
    purchaseIntent: dimension(observations, {
      classes: ['marketplace'],
      reasons: 'Observed Etsy marketplace evidence.',
      caveats: ['marketplace-evidence-is-not-sales'],
    }),
    competitionPressure: dimension(observations, {
      classes: ['marketplace'],
      valueKeys: ['listings', 'value', 'competition'],
      reasons: 'Observed Etsy listing competition evidence.',
      caveats: lowerBound ? ['competition-value-is-lower-bound'] : [],
    }),
    podFit: {
      state: podFitSupported ? 'supported' : 'weak',
      confidence: podFitSupported ? 'high' : 'low',
      value: null,
      observationIds: [],
      reasons: [podFitSupported
        ? 'Audience, buyer, and POD product are explicit.'
        : 'Audience, buyer, or POD product remains unclear.'],
      caveats: podFitSupported ? [] : ['pod-fit-review-required'],
    },
  };
}
