import type { Db } from "../db/index.ts";
import { eventDate } from "../scoring/score.ts";
import { normalizedTitle } from "../scoring/text.ts";

/**
 * Annual staples, learned from the family's own database: shows that ran around this time last
 * year (or earlier years) and aren't listed yet this year. "Last year: Santa's Farm Visit at
 * Fishkill Farms, Dec 13." Nothing is guessed; each staple points at last year's listing.
 */
export interface Staple {
  title: string;
  venue: string | null;
  /** Last year's date, local. */
  lastDate: string;
  sourceUrl: string | null;
  /** Number of past years it ran in this window. */
  years: number;
}

function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Looks at the window from today to `aheadDays` ahead, as it fell in each earlier year, and
 * returns the shows found there that have no listing from today on.
 */
export function annualStaples(
  db: Db,
  options: { today: string; timeZone: string; aheadDays?: number },
): Staple[] {
  const ahead = options.aheadDays ?? 45;
  const past = db
    .prepare(
      `SELECT title, venue_name, starts_at, source_url FROM events
       WHERE starts_at < ? AND status != 'cancelled' ORDER BY starts_at DESC`,
    )
    .all(`${shiftDays(options.today, -300)}T00:00:00Z`) as {
    title: string;
    venue_name: string | null;
    starts_at: string;
    source_url: string | null;
  }[];
  const upcoming = new Set(
    (
      db
        .prepare("SELECT title FROM events WHERE starts_at >= ? AND status != 'cancelled'")
        .all(`${options.today}T00:00:00Z`) as { title: string }[]
    ).map((r) => normalizedTitle(r.title)),
  );
  const [ty, tm, td] = options.today.split("-").map(Number) as [number, number, number];
  const found = new Map<string, Staple & { seenYears: Set<number> }>();
  for (const r of past) {
    const date = eventDate(r.starts_at, options.timeZone);
    // The same window, moved back a whole number of years. A window that starts in December
    // ends in the next January, so the window can start the year before the event.
    const md = `${String(tm).padStart(2, "0")}-${String(td).padStart(2, "0")}`;
    const eventYear = Number(date.slice(0, 4));
    const year = [eventYear, eventYear - 1].find((y) => {
      const from = `${y}-${md}`;
      return y < ty && date >= from && date <= shiftDays(from, ahead);
    });
    if (year === undefined) continue;
    const key = normalizedTitle(r.title);
    if (upcoming.has(key)) continue;
    const seen = found.get(key);
    if (seen) {
      seen.seenYears.add(year);
      seen.years = seen.seenYears.size;
      continue;
    }
    found.set(key, {
      title: r.title,
      venue: r.venue_name,
      lastDate: date,
      sourceUrl: r.source_url,
      years: 1,
      seenYears: new Set([year]),
    });
  }
  return [...found.values()]
    .map(({ seenYears: _, ...s }) => s)
    .sort((a, b) => b.years - a.years || a.lastDate.slice(5).localeCompare(b.lastDate.slice(5)));
}
