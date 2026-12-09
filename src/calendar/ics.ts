/** Fields an event needs to go on someone's calendar. */
export interface CalendarEvent {
  id: number;
  title: string;
  description: string | null;
  starts_at: string;
  ends_at: string | null;
  venue_name: string | null;
  address: string | null;
  town: string | null;
  source_url: string | null;
}

/** A timed event with no end goes on the calendar for this long; the text says so. */
const DEFAULT_LENGTH_MS = 60 * 60 * 1000;

/** Escapes TEXT values per RFC 5545 section 3.3.11. */
export function escapeText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** Folds lines longer than 75 octets, as RFC 5545 requires. */
export function foldLine(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf8");
    const limit = parts.length === 0 ? 75 : 74;
    if (size + n > limit) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += ch;
    size += n;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

function utcStamp(iso: string): string {
  return new Date(iso)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

function dateOnly(date: string): string {
  return date.replace(/-/g, "");
}

function nextDay(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Where, as one line: venue, address, town, skipping parts already contained in another. */
export function locationText(e: CalendarEvent): string | null {
  const parts: string[] = [];
  for (const part of [e.venue_name, e.address, e.town]) {
    if (part && !parts.some((p) => p.toLowerCase().includes(part.toLowerCase()))) parts.push(part);
  }
  return parts.length ? parts.join(", ") : null;
}

/** Start and end for a calendar entry. Date only events become all day entries. */
function span(e: CalendarEvent): {
  allDay: boolean;
  start: string;
  end: string;
  guessedEnd: boolean;
} {
  if (!e.starts_at.includes("T")) {
    const lastDay = e.ends_at && !e.ends_at.includes("T") ? e.ends_at : e.starts_at;
    return { allDay: true, start: e.starts_at, end: nextDay(lastDay), guessedEnd: false };
  }
  const end =
    e.ends_at?.includes("T") && Date.parse(e.ends_at) > Date.parse(e.starts_at)
      ? e.ends_at
      : new Date(Date.parse(e.starts_at) + DEFAULT_LENGTH_MS).toISOString();
  return { allDay: false, start: e.starts_at, end, guessedEnd: end !== e.ends_at };
}

function details(e: CalendarEvent, guessedEnd: boolean): string {
  const lines: string[] = [];
  if (e.description) lines.push(e.description);
  if (guessedEnd) lines.push("End time not listed by the source; shown as one hour.");
  if (e.source_url) lines.push(`Details: ${e.source_url}`);
  return lines.join("\n\n");
}

/** One VEVENT in a complete VCALENDAR, ready to download as a .ics file. */
export function toIcs(events: CalendarEvent[], now: Date = new Date()): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Outings//Kid outings//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];
  for (const e of events) {
    const s = span(e);
    lines.push(
      "BEGIN:VEVENT",
      `UID:outings-event-${e.id}@outings.local`,
      `DTSTAMP:${utcStamp(now.toISOString())}`,
    );
    if (s.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${dateOnly(s.start)}`, `DTEND;VALUE=DATE:${dateOnly(s.end)}`);
    } else {
      lines.push(`DTSTART:${utcStamp(s.start)}`, `DTEND:${utcStamp(s.end)}`);
    }
    lines.push(`SUMMARY:${escapeText(e.title)}`);
    const where = locationText(e);
    if (where) lines.push(`LOCATION:${escapeText(where)}`);
    const text = details(e, s.guessedEnd);
    if (text) lines.push(`DESCRIPTION:${escapeText(text)}`);
    if (e.source_url) lines.push(`URL:${e.source_url}`);
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}

/** Google Calendar "add event" template link. No API key or sign-in on our side. */
export function googleCalendarUrl(e: CalendarEvent): string {
  const s = span(e);
  const dates = s.allDay
    ? `${dateOnly(s.start)}/${dateOnly(s.end)}`
    : `${utcStamp(s.start)}/${utcStamp(s.end)}`;
  const url = new URL("https://calendar.google.com/calendar/render");
  url.searchParams.set("action", "TEMPLATE");
  url.searchParams.set("text", e.title);
  url.searchParams.set("dates", dates);
  const text = details(e, s.guessedEnd);
  // Google drops very long links; the source page has the rest.
  if (text)
    url.searchParams.set("details", text.length > 1200 ? `${text.slice(0, 1200)}...` : text);
  const where = locationText(e);
  if (where) url.searchParams.set("location", where);
  return url.toString();
}

/** Safe download name: "outings-toddler-storytime.ics". */
export function icsFileName(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return `outings-${slug || "event"}.ics`;
}
