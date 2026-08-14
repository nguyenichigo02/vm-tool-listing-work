const NICHE_PATTERNS = Object.freeze([
  ['profession-workplace', /\b(teacher|educator|nurse|nursing|doctor|physician|surgeon|therapist|dentist|firefighter|paramedic|emt|police|mechanic|electrician|welder|trucker|engineer|accountant|realtor|barber|stylist|chef|baker|farmer|construction|coworker|workplace)\b/i],
  ['hobby-outdoor', /\b(run(?:ner|ning)?|hiking|hiker|camping|camper|fishing|angler|hunting|hunter|gardening|gardener|golf|golfer|pickleball|cycling|cyclist|biking|climbing|climber|kayak|paddle|crafting|quilt|knitting|gaming|book club)\b/i],
  ['pet-owner', /\b(dog|puppy|cat|kitten|pet|pug|corgi|retriever|dachshund|bulldog|beagle|husky|poodle|chihuahua|rescue animal)\b/i],
  ['family-relationship', /\b(mom|mother|dad|father|parent|grandma|grandmother|grandpa|grandfather|wife|husband|daughter|son|sister|brother|aunt|uncle|family|couple|best friend)\b/i],
  ['regional-local', /\b(hometown|local|state pride|texas|california|florida|new york|ohio|georgia|tennessee|north carolina|south carolina|arizona|colorado|michigan|pennsylvania|chicago|austin|nashville|boston|seattle|portland|miami|atlanta|dallas|houston)\b/i],
  ['lifestyle-routine', /\b(coffee|gym|fitness|introvert|morning|weekend|work from home|self care|book lover|plant lover|homebody|road trip|lake life|beach life|camp life)\b/i],
  ['recurring-occasion', /\b(graduation|birthday|retirement|christmas|xmas|wedding|anniversary|reunion|bachelorette|father'?s day|mother'?s day|thanksgiving|halloween|valentine'?s day)\b/i],
  ['culture-meme-safe', /\b(meme|funny|humou?r|sarcastic|quote|saying|chaos|vibe|viral|inside joke)\b/i],
]);

const FAMILY_WEARERS = Object.freeze({
  'profession-workplace': 'professional or workplace team member',
  'hobby-outdoor': 'hobby or outdoor participant',
  'pet-owner': 'pet owner',
  'family-relationship': 'family or relationship member',
  'regional-local': 'local resident or hometown supporter',
  'lifestyle-routine': 'lifestyle identity wearer',
  'recurring-occasion': 'occasion participant or recipient',
  'culture-meme-safe': 'community member who recognizes the joke',
  unknown: null,
});

const SCORE_AXES = Object.freeze([
  'buyerClarity',
  'purchaseIntent',
  'durability',
  'competitionGap',
  'designability',
  'subnicheDepth',
  'ipSafety',
  'economicsEvidence',
]);

function score(scoreValue, evidenceStatus, reasons) {
  return { score: scoreValue, evidenceStatus, reasons };
}

function combinedText(candidate) {
  return [candidate?.theme, ...(candidate?.rawPhrases || [])].filter(Boolean).join(' ');
}

export function classifyNicheFamily(candidate = {}) {
  const text = combinedText(candidate);
  return NICHE_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] || 'unknown';
}

function buildNicheDefinition(candidate, family) {
  const facets = candidate.facets || {};
  const buyer = facets.buyer || (family === 'recurring-occasion' ? 'gift-giver-or-self' : family === 'unknown' ? null : 'self-or-gift-giver');
  const wearer = facets.wearerOrUser || FAMILY_WEARERS[family];
  return {
    family,
    buyer,
    wearer,
    identityOrOccasion: facets.occasion || facets.audience || (family === 'unknown' ? null : candidate.theme),
    product: candidate.podTranslation?.productType || facets.product || 'POD apparel tee',
    creativeAngle: facets.emotion || facets.personalization || (family === 'unknown' ? null : `${family} identity`),
  };
}

function buyerClarity(definition, facets) {
  if (facets?.buyer && facets?.wearerOrUser) return score(5, 'observed', ['buyer and wearer are explicit in the captured phrase']);
  if (facets?.audience || facets?.occasion) return score(4, 'observed', ['audience or purchase occasion is explicit in the captured phrase']);
  if (definition.family !== 'unknown' && definition.buyer && definition.wearer) return score(3, 'inferred', ['buyer and wearer are inferred from the recognized niche family']);
  return score(0, 'missing', ['buyer and wearer could not be identified']);
}

function purchaseIntent(candidate) {
  const groups = new Set([...(candidate.sourceGroups || []), ...(candidate.validationSourceGroups || [])]);
  if (groups.has('marketplace')) return score(5, 'observed', ['marketplace evidence was captured']);
  if (groups.has('search-language')) return score(4, 'observed', ['shopping or search language was captured']);
  if (groups.has('search-trend')) return score(2, 'observed', ['US search trend attention was captured, but buying intent is not proven']);
  if ([...groups].some((group) => ['community', 'social-video', 'cultural-velocity', 'visual-aesthetic', 'creator-video'].includes(group))) {
    return score(1, 'observed', ['only discussion or social attention was captured']);
  }
  return score(0, 'missing', ['no purchase-intent evidence was captured']);
}

function durability(candidate) {
  if (candidate.lifecycle === 'durable') return score(5, 'observed', ['comparable captures classify the candidate as durable']);
  if (candidate.lifecycle === 'seasonal') return score(3, 'observed', ['comparable captures classify a recurring seasonal window']);
  if (candidate.lifecycle === 'rising') return score(3, 'observed', ['comparable captures classify current growth, not long-term durability']);
  if (candidate.lifecycle === 'flash') return score(1, 'observed', ['candidate is classified as a short-lived flash']);
  return score(0, 'missing', ['comparable captures are missing, so durability is unknown']);
}

function observedMetric(observations, keys) {
  for (const observation of observations || []) {
    for (const key of keys) {
      const value = observation?.metrics?.[key];
      if (Number.isFinite(value)) return { key, value };
    }
  }
  return null;
}

function competitionGap(observations) {
  const metric = observedMetric(observations, ['competitionCount', 'listingCount', 'resultCount']);
  if (!metric) return score(0, 'missing', ['no comparable marketplace competition count was captured']);
  if (metric.value <= 1000) return score(4, 'observed', [`${metric.key}=${metric.value} indicates a relatively narrow result set`]);
  if (metric.value <= 5000) return score(3, 'observed', [`${metric.key}=${metric.value} indicates a moderate result set`]);
  return score(1, 'observed', [`${metric.key}=${metric.value} indicates a broad result set`]);
}

function designability(definition, facets) {
  const explicitFacets = [facets?.audience, facets?.occasion, facets?.emotion, facets?.personalization].filter(Boolean).length;
  if (definition.family !== 'unknown' && explicitFacets >= 2) return score(5, 'inferred', ['recognized niche plus multiple creative facets support distinct design routes']);
  if (definition.family !== 'unknown' && explicitFacets >= 1) return score(4, 'inferred', ['recognized niche plus one explicit creative facet supports design translation']);
  if (definition.family !== 'unknown') return score(3, 'inferred', ['recognized niche can be translated into identity apparel, but the creative hook needs validation']);
  return score(0, 'missing', ['no stable niche identity or occasion was identified for design translation']);
}

function subnicheDepth(definition, facets) {
  const dimensions = [facets?.audience, facets?.occasion, facets?.emotion, facets?.personalization].filter(Boolean).length;
  if (definition.family === 'unknown') return score(0, 'missing', ['no niche family was identified']);
  if (dimensions >= 3) return score(5, 'inferred', ['three or more explicit facets support sub-niche variants']);
  if (dimensions === 2) return score(4, 'inferred', ['two explicit facets support sub-niche variants']);
  if (dimensions === 1) return score(3, 'inferred', ['one explicit facet supports a first sub-niche split']);
  return score(1, 'inferred', ['family is known, but sub-niche facets are not yet captured']);
}

function ipSafety(candidate) {
  if (['watchlist', 'blocked'].includes(candidate.ipDecision)) return score(0, 'observed', ['named or protected reference was detected and requires quarantine']);
  if (candidate.ipDecision === 'review') return score(1, 'inferred', ['IP status requires manual review']);
  return score(3, 'inferred', ['no named IP was detected by the current screen; this is not legal clearance']);
}

function economicsEvidence(observations) {
  const metric = observedMetric(observations, ['grossMargin', 'netMargin', 'profit']);
  if (!metric) return score(0, 'missing', ['no unit economics evidence was captured']);
  return score(metric.value > 0 ? 3 : 1, 'observed', [`${metric.key}=${metric.value} was captured; verify product, fulfillment, and ad-cost scope`]);
}

function nicheDecision(candidate, definition, scorecard) {
  if (['watchlist', 'blocked'].includes(candidate.ipDecision)) {
    return { decision: 'quarantine', reasons: ['named IP or blocked IP status is isolated from validation'] };
  }
  const holdReasons = [];
  if (candidate.ipDecision === 'review') holdReasons.push('manual IP review is required');
  if (definition.family === 'unknown') holdReasons.push('niche family is not yet identifiable');
  if (scorecard.buyerClarity.score < 3) holdReasons.push('buyer clarity is below the validation threshold');
  if (scorecard.designability.score < 3) holdReasons.push('designability is below the validation threshold');
  if (scorecard.purchaseIntent.score < 2) holdReasons.push('only social/community attention or no demand evidence is available');
  if (holdReasons.length) return { decision: 'hold', reasons: holdReasons };
  return { decision: 'validate', reasons: ['recognizable niche, usable buyer frame, designability, and at least search-trend evidence are present'] };
}

export function scoreNicheCandidate(candidate = {}, observations = []) {
  const family = classifyNicheFamily(candidate);
  const nicheDefinition = buildNicheDefinition(candidate, family);
  const facets = candidate.facets || {};
  const scorecard = {
    buyerClarity: buyerClarity(nicheDefinition, facets),
    purchaseIntent: purchaseIntent(candidate),
    durability: durability(candidate),
    competitionGap: competitionGap(observations),
    designability: designability(nicheDefinition, facets),
    subnicheDepth: subnicheDepth(nicheDefinition, facets),
    ipSafety: ipSafety(candidate),
    economicsEvidence: economicsEvidence(observations),
  };
  const decision = nicheDecision(candidate, nicheDefinition, scorecard);
  return {
    ...structuredClone(candidate),
    nicheDefinition,
    nicheScorecard: scorecard,
    nicheDecision: decision.decision,
    nicheDecisionReasons: decision.reasons,
  };
}

export const NICHE_SCORE_AXES = SCORE_AXES;
