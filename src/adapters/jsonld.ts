import * as cheerio from "cheerio";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes, htmlToText, parseCost } from "../events/text.ts";
import { monthsInWindow, zonedToUtc } from "../events/time.ts";
import type { Adapter, AdapterContext } from "./types.ts";
import { applyDefaultVenue, matchesCategories } from "./types.ts";

type Json = Record<string, unknown>;

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/** Every schema.org Event object in a page's JSON-LD blocks (arrays and @graph flattened). */
export function findJsonLdEvents(html: string): Json[] {
  const $ = cheerio.load(html);
  const out: Json[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (!node || typeof node !== "object") return;
    const obj = node as Json;
    if (Array.isArray(obj["@graph"])) visit(obj["@graph"]);
    const types = ([] as unknown[]).concat(obj["@type"] ?? []).map(String);
    if (types.some((t) => /Event$/.test(t))) out.push(obj);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    // Some sites leave raw newlines or tabs inside strings, which JSON.parse refuses.
    const text = [...$(el).text()].map((c) => (c.charCodeAt(0) < 32 ? " " : c)).join("");
    try {
      visit(JSON.parse(text));
    } catch {
      // One broken block never hides the others.
    }
  });
  return out;
}

function str(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number") return String(value);
  return null;
}

function first(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

/** "PT7200S", "PT1H30M" to minutes; null when unreadable. */
export function isoDurationMinutes(text: string | null): number | null {
  if (!text) return null;
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(text.trim());
  if (!m) return null;
  const [, d, h, mi, s] = m.map((x) => Number(x ?? 0));
  const minutes = (d ?? 0) * 1440 + (h ?? 0) * 60 + (mi ?? 0) + Math.round((s ?? 0) / 60);
  return minutes > 0 ? minutes : null;
}

/**
 * A schema.org date to what the event model stores: a UTC instant when there's a time, a plain
 * date when there isn't. Times without an offset are read in the settings zone.
 */
export function readSchemaDate(
  value: string | null,
  doorTime: string | null,
  timeZone: string,
): string | null {
  if (!value) return null;
  const m =
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      value.trim(),
    );
  if (!m) return null;
  const [, date, time, offset] = m as unknown as [string, string, string?, string?];
  if (!time) {
    const door = doorTime?.match(/^(\d{2}:\d{2}(?::\d{2})?)/)?.[1];
    return door ? zonedToUtc(date, door, timeZone) : date;
  }
  if (offset) {
    const d = new Date(`${date}T${time}${offset === "Z" ? "Z" : offset}`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return zonedToUtc(date, time, timeZone);
}

interface PlaceParts {
  venue: string | null;
  address: string | null;
  town: string | null;
}

/** "Red Hook Public Library, 7444 S Broadway, Red Hook, NY, 12571" into its parts. */
export function splitAddress(text: string): PlaceParts {
  const parts = text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  // Leading parts with no digits are names: "Miss Julie's Project Room, Pleasant Valley Library,
  // 1584 Main St, ..." keeps both names as the venue and the address starts at the house number.
  const names: string[] = [];
  while (parts.length > 2 && parts[0] && !/\d/.test(parts[0])) names.push(parts.shift() ?? "");
  const venue = names.length > 0 ? names.join(", ") : null;
  const stateIndex = parts.findIndex((p) => /^[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?$/.test(p));
  const town = stateIndex > 0 ? (parts[stateIndex - 1] ?? null) : null;
  return { venue, address: parts.join(", ") || null, town };
}

function readPlace(location: unknown): PlaceParts {
  const place = first(location);
  if (typeof place === "string") return splitAddress(place);
  if (!place || typeof place !== "object") return { venue: null, address: null, town: null };
  const p = place as Json;
  if (String(p["@type"] ?? "") === "VirtualLocation")
    return { venue: "Online", address: null, town: null };
  const name = str(p.name);
  const addr = first(p.address);
  if (typeof addr === "string") {
    const parts = splitAddress(addr);
    const room = name && parts.venue && name !== parts.venue ? `${name}, ${parts.venue}` : null;
    return { ...parts, venue: room ?? parts.venue ?? name };
  }
  if (addr && typeof addr === "object") {
    const a = addr as Json;
    const town = str(a.addressLocality);
    const line = [
      str(a.streetAddress),
      town,
      [str(a.addressRegion), str(a.postalCode)].filter(Boolean).join(" "),
    ]
      .filter(Boolean)
      .join(", ");
    return { venue: name, address: line || null, town };
  }
  return { venue: name, address: null, town: null };
}

function readImage(image: unknown): string | null {
  const img = first(image);
  const url = typeof img === "string" ? img : str((img as Json | undefined)?.url);
  return url && /^https?:\/\//.test(url) ? url : null;
}

function readCost(offers: unknown): string | null {
  const offer = first(offers) as Json | undefined;
  if (!offer || typeof offer !== "object") return null;
  const price = str(offer.price);
  if (price === null) return null;
  return /^\d+(\.\d+)?$/.test(price) ? `$${price}` : decodeTitle(price);
}

/** One schema.org Event to the event model; null when it has no usable name or start. */
export function jsonLdToEvent(e: Json, ctx: AdapterContext, pageUrl: string): EventInput | null {
  const title = decodeTitle(str(e.name) ?? "");
  const timeZone = ctx.settings.timezone;
  const doorTime = str(e.doorTime);
  const startsAt = readSchemaDate(str(e.startDate), doorTime, timeZone);
  if (!title || !startsAt) return null;

  let endsAt: string | null = null;
  const minutes = isoDurationMinutes(str(e.duration));
  if (startsAt.includes("T") && minutes) {
    endsAt = new Date(Date.parse(startsAt) + minutes * 60_000).toISOString();
  } else {
    const end = readSchemaDate(str(e.endDate), null, timeZone);
    if (end && end > startsAt && end.includes("T") === startsAt.includes("T")) endsAt = end;
  }

  // Some sites escape their HTML twice; a second pass turns "<a ...>Learn More</a>" into text.
  let description = htmlToText(str(e.description));
  if (description && /<[a-z][^>]*>/i.test(description)) description = htmlToText(description);
  description = description?.replace(/\s*…?\s*(Learn|Read) More\s*$/i, "").trim() || null;
  const place = readPlace(e.location);
  const url = str(e.url);
  const sourceUrl = url && /^https?:\/\//.test(url) ? url : null;
  const categories = ([] as unknown[])
    .concat(e.keywords ?? [])
    .flatMap((k) => (typeof k === "string" ? k.split(",") : []))
    .map((k) => k.trim())
    .filter(Boolean);
  const costText = readCost(e.offers);
  const cancelled = /Cancelled|Canceled/i.test(str(e.eventStatus) ?? "");

  const event: EventInput = {
    ...blankEvent({
      source_event_key: str(e["@id"]) ?? sourceUrl ?? `${pageUrl}#${title}@${startsAt}`,
      title,
      starts_at: startsAt,
      extraction_method: "feed",
    }),
    description,
    image_url: readImage(e.image),
    categories,
    ends_at: endsAt,
    all_day: null,
    status: cancelled ? "cancelled" : "scheduled",
    venue_name: place.venue,
    address: place.address,
    town: place.town,
    cost_text: costText,
    ...parseCost(costText),
    ...extractAge(title, description, categories),
    duration_minutes: minutes ?? durationMinutes(startsAt, endsAt),
    source_url: sourceUrl,
  };
  return applyDefaultVenue(event, ctx.source);
}

/** Reads every page, keeps events in the window, one row per event key. */
export async function readJsonLdPages(
  ctx: AdapterContext,
  urls: string[],
): Promise<{ events: EventInput[]; httpStatus: number | null; notes: string[] }> {
  const byKey = new Map<string, EventInput>();
  const notes: string[] = [];
  let httpStatus: number | null = null;
  for (const url of urls) {
    const result = await ctx.fetcher.get(url, { accept: "text/html" });
    httpStatus ??= result.status;
    for (const raw of findJsonLdEvents(result.body)) {
      const event = jsonLdToEvent(raw, ctx, url);
      if (!event) {
        notes.push("skipped an event with no name or start date");
        continue;
      }
      const day = event.starts_at.slice(0, 10);
      if (day < ctx.fromDate || day > ctx.toDate) continue;
      if (matchesCategories(event.categories, ctx.source.categories))
        byKey.set(event.source_event_key, event);
    }
  }
  return { events: [...byKey.values()], httpStatus, notes };
}

/**
 * Any page that lists events as schema.org JSON-LD (many CMS and calendar plugins do). The url
 * may hold {yyyy}, {mm} and {month} (lowercase month name), and is then read once per month.
 */
export const jsonLdAdapter: Adapter = async (ctx) => {
  const template = ctx.source.url;
  if (!/\{(yyyy|mm|month)\}|%7B(yyyy|mm|month)%7D/i.test(template)) {
    return readJsonLdPages(ctx, [template]);
  }
  const urls = monthsInWindow(ctx.fromDate, ctx.settings.months_ahead).map(({ year, month }) =>
    template
      .replace(/\{yyyy\}|%7Byyyy%7D/gi, String(year))
      .replace(/\{mm\}|%7Bmm%7D/gi, String(month).padStart(2, "0"))
      .replace(/\{month\}|%7Bmonth%7D/gi, MONTH_NAMES[month - 1] as string),
  );
  return readJsonLdPages(ctx, urls);
};

/**
 * Assabet Interactive library calendars (name.assabetinteractive.com/calendar/). Each month page
 * (/calendar/2026-december/) lists its events as JSON-LD with room, address and duration. The
 * site asks for 20 seconds between requests in robots.txt, which the fetcher honours.
 */
export const assabetAdapter: Adapter = async (ctx) => {
  const base = new URL(ctx.source.url);
  const root = `${base.origin}/calendar/`;
  const urls = monthsInWindow(ctx.fromDate, ctx.settings.months_ahead).map(
    ({ year, month }) => `${root}${year}-${MONTH_NAMES[month - 1]}/`,
  );
  return readJsonLdPages(ctx, urls);
};
