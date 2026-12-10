const STOP = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "at",
  "in",
  "on",
  "for",
  "with",
  "to",
  "by",
  "from",
  "presents",
  "present",
  "hosts",
  "host",
  "featuring",
  "join",
  "us",
  "s",
]);

/** Lowercased words, punctuation and accents removed. */
export function words(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean);
}

/**
 * Title words that say what the event is: stop words dropped, and venue words dropped so
 * "Wellness Wednesday at the Mid-Hudson Discovery Museum: Toddler & Me" matches the museum's own
 * "Wellness Wednesday: Toddler & Me".
 */
export function titleTokens(title: string, venueWords: Iterable<string> = []): Set<string> {
  const drop = new Set(venueWords);
  // Drop parenthesized date notes like "(Dec. 4-Jan. 17)".
  const cleaned = title.replace(/\([^)]*\d[^)]*\)/g, " ");
  return new Set(words(cleaned).filter((w) => !STOP.has(w) && !drop.has(w)));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}

/** Normalized title for grouping repeats: "Pre-K Storytime!" and "pre k storytime" are one. */
export function normalizedTitle(title: string): string {
  return [...titleTokens(title)].join(" ");
}

/**
 * Sørensen-Dice similarity of two strings over letter pairs, 0 to 1. Catches spelling and
 * spacing differences that word matching misses ("Storytime" and "Story Time", "Holliday").
 */
export function dice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return a === b && a.length > 0 ? 1 : 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const p = a.slice(i, i + 2);
    pairs.set(p, (pairs.get(p) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const p = b.slice(i, i + 2);
    const n = pairs.get(p) ?? 0;
    if (n > 0) {
      shared++;
      pairs.set(p, n - 1);
    }
  }
  return (2 * shared) / (a.length - 1 + (b.length - 1));
}
