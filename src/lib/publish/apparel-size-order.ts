const APPAREL_SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL", "6XL"];

/** Sort actual apparel size values canonically, keeping unknown labels after known sizes. */
export function orderApparelSizes(values: string[]): string[] {
  const seen = new Set<string>();
  const unique = values
    .map((value) => value.trim())
    .filter((value) => {
      if (!value) return false;
      const key = value.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const rankBySize = new Map(APPAREL_SIZE_ORDER.map((size, index) => [size.toLowerCase(), index]));

  return unique.sort((a, b) => {
    const rankA = rankBySize.get(a.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    const rankB = rankBySize.get(b.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) return rankA - rankB;
    return a.localeCompare(b);
  });
}
