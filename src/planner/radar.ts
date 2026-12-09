import type { RankedEvent } from "../scoring/rank.ts";
import { needsBooking } from "../scoring/score.ts";
import { normalizedTitle } from "../scoring/text.ts";

/**
 * Registration radar: recommended outings that need booking, soonest first. When the source
 * gives a date registration opens, that date leads; otherwise the event date does. Only what the
 * listing says is shown; we never guess an opening date.
 */
export interface RadarItem {
  ranked: RankedEvent;
  /** "opens" when the source names an opening date still ahead; else "book now". */
  kind: "opens" | "book now";
  /** Local date the reminder is about: the opening date or the event date. */
  when: string;
  /** Days from today until `when`. */
  daysLeft: number;
  /** Later dates of the same event that also need booking. */
  moreDates: string[];
  link: string | null;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

export function registrationRadar(ranked: RankedEvent[], today: string, limit = 8): RadarItem[] {
  const items: RadarItem[] = [];
  const byShow = new Map<string, RadarItem>();
  const sorted = [...ranked].sort((a, b) => a.event.starts_at.localeCompare(b.event.starts_at));
  for (const r of sorted) {
    // Same-day booking is rarely possible; the radar looks ahead.
    if (!r.recommended || r.date <= today || !needsBooking(r.event)) continue;
    const show = normalizedTitle(r.event.title);
    const seen = byShow.get(show);
    if (seen) {
      // Two sessions on one day are one date to book for.
      if (r.date !== seen.ranked.date && !seen.moreDates.includes(r.date))
        seen.moreDates.push(r.date);
      continue;
    }
    const opens = r.event.registration_opens_at?.slice(0, 10) ?? null;
    const kind = opens && opens > today ? "opens" : "book now";
    const when = kind === "opens" && opens ? opens : r.date;
    const item: RadarItem = {
      ranked: r,
      kind,
      when,
      daysLeft: daysBetween(today, when),
      moreDates: [],
      link: r.event.registration_url ?? r.event.source_url,
    };
    byShow.set(show, item);
    items.push(item);
  }
  return items
    .sort((a, b) => a.when.localeCompare(b.when) || b.ranked.score - a.ranked.score)
    .slice(0, limit);
}
