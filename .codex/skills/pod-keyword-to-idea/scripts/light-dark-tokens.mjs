const DEFAULT_PALETTE = Object.freeze({ lightGarment: '#F4F1EA', darkGarment: '#1D1F24', inkPrimary: '#171717', inkSecondary: '#6B6257', accent: '#D8673D', darkInkPrimary: '#F8F6F0', darkInkSecondary: '#D5CDC0', darkAccent: '#F08A5D', outline: '#171717', darkOutline: '#F8F6F0' });

export function buildLightDarkTokens(route = {}, palette = {}) {
  const colors = { ...DEFAULT_PALETTE, ...(palette || {}) };
  const compositionId = route.compositionId || `composition_${String(route.compositionMechanic || 'route').replace(/\W+/g, '-').toLowerCase()}`;
  return {
    compositionId,
    wording: route.hook ?? null,
    hierarchy: route.hierarchy,
    light: { garment: colors.lightGarment, inkPrimary: colors.inkPrimary, inkSecondary: colors.inkSecondary, accent: colors.accent, outline: colors.outline },
    dark: { garment: colors.darkGarment, inkPrimary: colors.darkInkPrimary, inkSecondary: colors.darkInkSecondary, accent: colors.darkAccent, outline: colors.darkOutline },
  };
}

export const LIGHT_DARK_TOKEN_KEYS = Object.freeze(['garment', 'inkPrimary', 'inkSecondary', 'accent', 'outline']);
