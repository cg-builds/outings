/**
 * Reads the free text times that calendar pages print ("10am-3pm", "1-3pm", "10:15-11:15am",
 * "10:00 - 11:00 am", "5:30-7PM", "Noon"). No date library: only what these pages need.
 */

export interface TimeRange {
  /** 24 hour "HH:MM:00". */
  start: string;
  end: string | null;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

interface Clock {
  hour: number;
  minute: number;
  meridiem: "am" | "pm" | null;
}

const CLOCK = String.raw`(noon|midnight|\d{1,2}(?::\d{2})?\s*(?:[ap]\.?\s*m\.?)?)`;

function readClock(text: string): Clock | null {
  const t = text.trim().toLowerCase().replace(/\./g, "").replace(/\s+/g, "");
  if (t === "noon") return { hour: 12, minute: 0, meridiem: "pm" };
  if (t === "midnight") return { hour: 0, minute: 0, meridiem: "am" };
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(t);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute, meridiem: (m[3] as "am" | "pm" | undefined) ?? null };
}

function to24(c: Clock, meridiem: "am" | "pm" | null): number | null {
  const mer = c.meridiem ?? meridiem;
  if (c.hour > 12) return c.hour * 60 + c.minute;
  if (!mer) return null;
  const h = (c.hour % 12) + (mer === "pm" ? 12 : 0);
  return h * 60 + c.minute;
}

function hhmm(minutes: number): string {
  const h = Math.floor(minutes / 60) % 24;
  return `${String(h).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`;
}

/**
 * The first time or time range in text. A start without am/pm takes the end's ("1-3pm" is
 * 1pm), unless that would put it after the end ("11-1pm" is 11am). Null when no clock time
 * with a known half of the day is found: a bare "10" is not a time.
 */
export function parseTimeRange(text: string): TimeRange | null {
  const range = new RegExp(`${CLOCK}\\s*(?:-|–|—|to|until)\\s*${CLOCK}`, "i").exec(text);
  if (range) {
    const a = readClock(range[1] as string);
    const b = readClock(range[2] as string);
    if (a && b) {
      const end = to24(b, null);
      if (end !== null) {
        let start = to24(a, b.meridiem);
        if (start !== null && !a.meridiem && start > end && b.meridiem === "pm") {
          start = to24(a, "am");
        }
        if (start !== null) return { start: hhmm(start), end: hhmm(end) };
      }
    }
  }
  const single = new RegExp(`(?:^|[^\\d:])${CLOCK}`, "gi");
  for (const m of text.matchAll(single)) {
    const c = readClock(m[1] as string);
    if (!c) continue;
    const start = to24(c, null);
    if (start !== null && (c.meridiem || c.hour > 12 || /noon|midnight/i.test(m[1] as string))) {
      return { start: hhmm(start), end: null };
    }
  }
  return null;
}

/**
 * "Thursday, Dec. 10", "December 10, 2026" or "Dec 10" to "2026-12-10". Without a year, the
 * date is placed on or after today, allowing a month back for listings still shown.
 */
export function parseMonthDay(text: string, today: string): string | null {
  const m =
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?/i.exec(
      text,
    );
  if (!m) return null;
  const month = MONTHS[(m[1] as string).toLowerCase()] as number;
  const day = Number(m[2]);
  if (day < 1 || day > 31) return null;
  const [ty, tm] = today.split("-").map(Number) as [number, number];
  let year = m[3] ? Number(m[3]) : ty;
  if (!m[3] && month < tm - 1) year = ty + 1;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1) return null;
  return date.toISOString().slice(0, 10);
}
