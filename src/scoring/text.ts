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
