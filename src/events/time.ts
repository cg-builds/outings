/**
 * Converts a wall clock time in a named zone to a UTC ISO instant, without a date library.
 * "2026-12-09", "10:30:00", "America/New_York" gives "2026-12-09T15:30:00.000Z".
 */
export function zonedToUtc(date: string, time: string, timeZone: string): string {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi, s] = time.split(":").map(Number);
  if ([y, mo, d, h, mi].some((n) => n === undefined || Number.isNaN(n))) {
    throw new Error(`cannot read date "${date}" and time "${time}"`);
  }
  const asUtc = Date.UTC(y as number, (mo as number) - 1, d, h, mi, s ?? 0);
  // Two passes handle the hour around a daylight saving change.
  let guess = asUtc - offsetMs(asUtc, timeZone);
  guess = asUtc - offsetMs(guess, timeZone);
  return new Date(guess).toISOString();
}

function offsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return wall - Math.floor(instant / 1000) * 1000;
}

/** The calendar date ("2026-12-09") of an instant in a zone. */
export function localDate(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/** Months from the current one through monthsAhead later, as {year, month (1-12)}. */
export function monthsInWindow(
  today: string,
  monthsAhead: number,
): { year: number; month: number }[] {
  const [y, m] = today.split("-").map(Number) as [number, number];
  const out: { year: number; month: number }[] = [];
  for (let i = 0; i <= monthsAhead; i++) {
    const index = m - 1 + i;
    out.push({ year: y + Math.floor(index / 12), month: (index % 12) + 1 });
  }
  return out;
}

/** Last calendar date of the window: the end of the month monthsAhead after today's month. */
export function windowEndDate(today: string, monthsAhead: number): string {
  const last = monthsInWindow(today, monthsAhead).at(-1) as { year: number; month: number };
  const day = new Date(Date.UTC(last.year, last.month, 0)).getUTCDate();
  return `${last.year}-${String(last.month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
