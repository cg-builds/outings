import { normalizedTitle } from "./text.ts";

export interface RecurringCandidate {
  id: number;
  source_id: string;
  title: string;
  starts_at: string;
  series_key: string | null;
}

/** How many times something must show up in the window to count as a regular. */
export const REGULAR_MIN = 3;

function weekdayAndTime(startsAt: string, timeZone: string): string {
  if (!startsAt.includes("T")) {
    return `${new Date(`${startsAt}T12:00:00Z`).getUTCDay()} all-day`;
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(startsAt));
}

/**
 * Events that repeat: a source's series with 3 or more dates, or the same title on the same
 * weekday and time 3 or more times (sources that don't mark series, like The Events Calendar).
 * Returns the ids of every occurrence of a regular.
 */
export function findRegulars(events: RecurringCandidate[], timeZone: string): Set<number> {
  const groups = new Map<string, number[]>();
  const add = (key: string, id: number) => groups.set(key, [...(groups.get(key) ?? []), id]);
  for (const e of events) {
    if (e.series_key) add(`series|${e.source_id}|${e.series_key}`, e.id);
    add(
      `slot|${e.source_id}|${normalizedTitle(e.title)}|${weekdayAndTime(e.starts_at, timeZone)}`,
      e.id,
    );
  }
  const regular = new Set<number>();
  for (const ids of groups.values()) {
    if (new Set(ids).size >= REGULAR_MIN) for (const id of ids) regular.add(id);
  }
  return regular;
}
