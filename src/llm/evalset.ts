import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import * as cheerio from "cheerio";
import type { ExtractedEvent } from "./extract.ts";

/**
 * The eval set: real listings with the answer a careful reader would give.
 *
 * Two kinds of listing, both real:
 * - "page": the text of a cached Destination Dutchess event page (messy: labels, contact lines,
 *   "Check the Weather", the date written out). Gold comes from the stored event, which the
 *   deterministic adapter read from that page and the calendar JSON.
 * - "blurb": a library or museum feed item written out the way a newsletter lists it. Gold is
 *   the feed's own fields.
 *
 * Gold labels are drafted by code from the source's fields and checked by Claude. CG has not
 * reviewed them yet; the README says so.
 */
export interface EvalItem {
  id: string;
  kind: "page" | "blurb";
  source_url: string | null;
  text: string;
  gold: ExtractedEvent;
}

interface Row {
  id: number;
  source_id: string;
  title: string;
  description: string | null;
  starts_at: string;
  ends_at: string | null;
  all_day: number | null;
  venue_name: string | null;
  address: string | null;
  town: string | null;
  cost_text: string | null;
  age_text: string | null;
  source_url: string | null;
}

const TZ = "America/New_York";

export function localParts(iso: string): { date: string; time: string } {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

function spoken(iso: string): { day: string; time: string } {
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-US", {
    timeZone: TZ,
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  const time = d
    .toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" })
    .toLowerCase();
  return { day, time };
}

/** Registration as written in the text, or null when the text says nothing. */
export function registrationFromText(text: string): ExtractedEvent["registration"] {
  if (
    /no (registration|sign[- ]?ups?|tickets?|reservations?) (is |are )?(required|needed|necessary)|drop[- ]in/i.test(
      text,
    )
  )
    return "none";
  if (
    /(registration|pre-?registration|sign[- ]?up|tickets?|reservations?) (is |are )?(required|needed|mandatory)|required (registration|reservations?|tickets?)|registration (is )?(due )?by |must (pre-?)?register|please register|register (in advance|ahead|online)/i.test(
      text,
    )
  )
    return "required";
  if (
    /(registration|pre-?registration|reservations?|tickets?) (is |are )?(recommended|encouraged|suggested)|best to (pre-?)?register/i.test(
      text,
    )
  )
    return "recommended";
  return null;
}

function timed(row: Row): boolean {
  return (
    row.all_day !== 1 &&
    /T\d\d:\d\d/.test(row.starts_at) &&
    !/T00:00:00(\.000)?$/.test(row.starts_at)
  );
}

function goldFor(row: Row, title: string, text: string): ExtractedEvent {
  const start = localParts(row.starts_at);
  const end = row.ends_at ? localParts(row.ends_at) : null;
  return {
    title,
    date: start.date,
    start_time: timed(row) ? start.time : null,
    end_time: timed(row) && end && end.date === start.date ? end.time : null,
    venue_name: row.venue_name,
    address: row.address,
    town: row.town ?? townFromAddress(row.address),
    cost_text: row.cost_text,
    age_text: row.age_text,
    registration: registrationFromText(text),
  };
}

/** "2 Main St Hyde Park New York 12538" or "..., Hyde Park, NY 12538" gives "Hyde Park". */
export function townFromAddress(address: string | null): string | null {
  if (!address) return null;
  const comma = /,\s*([A-Z][A-Za-z.' ]+?),?\s+(?:NY|New York)\b/.exec(address);
  if (comma?.[1]) return comma[1].trim();
  const bare =
    /\b(?:St|Street|Rd|Road|Ave|Avenue|Dr|Drive|Ln|Lane|Route \d+)\.?\s+([A-Z][A-Za-z]+(?: [A-Z][A-Za-z]+)*)\s+(?:NY|New York)\b/.exec(
      address,
    );
  return bare?.[1] ?? null;
}

export interface LabelFix {
  title: string;
  field: keyof ExtractedEvent;
  value: string | null;
}

/** Applies hand corrections by exact title. */
export function applyFixes(items: EvalItem[], fixes: LabelFix[]): number {
  let applied = 0;
  for (const fix of fixes) {
    for (const item of items) {
      if (item.gold.title === fix.title) {
        (item.gold as Record<string, string | null>)[fix.field] = fix.value;
        applied++;
      }
    }
  }
  return applied;
}

/** Plain text of a Dutchess event page: the heading plus the event section, as a reader sees it. */
export function dutchessPageText(html: string): { title: string; text: string } {
  const $ = cheerio.load(html);
  $("script,style,noscript").remove();
  $("br").replaceWith("\n");
  const title = $(".page__header").first().text().replace(/\s+/g, " ").trim();
  const body = $("section.attraction__content")
    .text()
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  return { title, text: `${title}\n${body}` };
}

export function blurbText(row: Row): string {
  const start = spoken(row.starts_at);
  const lines = [row.title];
  if (timed(row)) {
    const end = row.ends_at ? spoken(row.ends_at) : null;
    lines.push(
      `${start.day}, ${start.time}${end && end.day === start.day ? ` to ${end.time}` : ""}`,
    );
  } else {
    lines.push(start.day);
  }
  const where = [row.venue_name, row.address].filter(Boolean).join(", ");
  if (where) lines.push(where);
  if (row.cost_text) lines.push(row.cost_text);
  if (row.description) lines.push(row.description);
  return lines.join("\n");
}

export interface BuildOptions {
  cacheDir: string;
  blurbs: number;
}

export function buildEvalSet(db: Database.Database, options: BuildOptions): EvalItem[] {
  const rows = db
    .prepare(
      `select id, source_id, title, description, starts_at, ends_at, all_day, venue_name, address,
              town, cost_text, age_text, source_url from events order by starts_at`,
    )
    .all() as Row[];
  const byUrl = new Map(rows.filter((r) => r.source_url).map((r) => [r.source_url, r]));
  const items: EvalItem[] = [];

  const dir = path.join(options.cacheDir, "destinationdutchess.com");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  for (const file of files) {
    const cached = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as {
      url?: string;
      body?: string;
    };
    if (!cached.url?.includes("/event-view/") || !cached.body) continue;
    const row = byUrl.get(cached.url);
    if (!row) continue;
    const { title, text } = dutchessPageText(cached.body);
    if (!title) continue;
    items.push({
      id: `page-${row.id}`,
      kind: "page",
      source_url: row.source_url,
      text,
      gold: goldFor(row, title, text),
    });
  }

  // Blurbs: one per distinct title, longest descriptions first (the messiest), alternating sources.
  const seen = new Set(items.map((i) => i.gold.title.toLowerCase()));
  const pools = ["hyde-park-library", "mid-hudson-discovery-museum"].map((id) =>
    rows
      .filter((r) => r.source_id === id && (r.description?.length ?? 0) > 20)
      .sort((a, b) => (b.description?.length ?? 0) - (a.description?.length ?? 0)),
  );
  let added = 0;
  for (let i = 0; added < options.blurbs && pools.some((p) => p.length > 0); i++) {
    const pool = pools[i % pools.length];
    const row = pool?.shift();
    if (!row || seen.has(row.title.toLowerCase())) continue;
    seen.add(row.title.toLowerCase());
    const text = blurbText(row);
    items.push({
      id: `blurb-${row.id}`,
      kind: "blurb",
      source_url: row.source_url,
      text,
      gold: goldFor(row, row.title, text),
    });
    added++;
  }
  return items;
}
