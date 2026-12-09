import ICAL from "ical.js";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes, htmlToText } from "../events/text.ts";
import { monthsInWindow } from "../events/time.ts";
import type { Adapter, AdapterContext } from "./types.ts";
import { applyDefaultVenue, matchesCategories } from "./types.ts";

const MAX_OCCURRENCES_PER_EVENT = 1000;

interface Feed {
  text: string;
  /** Only keep occurrences on these dates (inclusive), as YYYY-MM-DD. */
  from: string;
  to: string;
}

/**
 * Any iCal feed. Repeating events (RRULE) are expanded into one row per occurrence inside the
 * window, with exceptions (RECURRENCE-ID) and EXDATEs applied by ical.js.
 *
 * WordPress "My Calendar" feeds only cover one month and take ?yr=&month= for others. With
 * month_params each month is fetched on its own, and each feed only supplies occurrences in its
 * own month, because the plugin restarts every repeating event at its first date in that month.
 */
export const icsAdapter: Adapter = async (ctx) => {
  const feeds: Feed[] = [];
  let httpStatus: number | null = null;

  if (ctx.source.month_params) {
    for (const { year, month } of monthsInWindow(ctx.fromDate, ctx.settings.months_ahead)) {
      const url = new URL(ctx.source.url);
      url.searchParams.set("yr", String(year));
      url.searchParams.set("month", String(month));
      const result = await ctx.fetcher.get(url.toString(), { accept: "text/calendar" });
      httpStatus ??= result.status;
      const mm = String(month).padStart(2, "0");
      const monthStart = `${year}-${mm}-01`;
      const monthEnd = `${year}-${mm}-${new Date(Date.UTC(year, month, 0)).getUTCDate()}`;
      feeds.push({
        text: result.body,
        from: maxDate(monthStart, ctx.fromDate),
        to: minDate(monthEnd, ctx.toDate),
      });
    }
  } else {
    const result = await ctx.fetcher.get(ctx.source.url, { accept: "text/calendar" });
    httpStatus = result.status;
    feeds.push({ text: result.body, from: ctx.fromDate, to: ctx.toDate });
  }

  const byKey = new Map<string, EventInput>();
  for (const feed of feeds) {
    for (const event of readFeed(feed, ctx)) byKey.set(event.source_event_key, event);
  }
  return { events: [...byKey.values()], httpStatus, notes: [] };
};

function readFeed(feed: Feed, ctx: AdapterContext): EventInput[] {
  let root: ICAL.Component;
  try {
    root = new ICAL.Component(ICAL.parse(feed.text));
  } catch (err) {
    throw new Error(`the feed is not valid iCal: ${(err as Error).message}`);
  }
  for (const tz of root.getAllSubcomponents("vtimezone")) {
    ICAL.TimezoneService.register(tz);
  }

  const vevents = root.getAllSubcomponents("vevent");
  const exceptions = vevents.filter((v) => v.hasProperty("recurrence-id"));
  const masters = vevents.filter((v) => !v.hasProperty("recurrence-id"));
  const out: EventInput[] = [];

  for (const vevent of masters) {
    const event = new ICAL.Event(vevent);
    for (const ex of exceptions) {
      if (ex.getFirstPropertyValue("uid") === event.uid) event.relateException(ex);
    }
    const categories = readCategories(vevent);
    if (!matchesCategories(categories, ctx.source.categories)) continue;

    if (!event.isRecurring()) {
      const start = event.startDate;
      if (start && inRange(dateOf(start), feed)) {
        out.push(toEvent(event, vevent, start, event.endDate, categories, ctx));
      }
      continue;
    }

    const iterator = event.iterator();
    let produced = 0;
    for (let i = 0; i < MAX_OCCURRENCES_PER_EVENT; i++) {
      const next = iterator.next();
      if (!next) break;
      produced++;
      const day = dateOf(next);
      if (day > feed.to) break;
      if (day < feed.from) continue;
      const details = event.getOccurrenceDetails(next);
      out.push(
        toEvent(
          details.item,
          details.item.component,
          details.startDate,
          details.endDate,
          categories,
          ctx,
          vevent,
        ),
      );
    }
    // RFC 5545: DTSTART is always the first instance. Some feeds (My Calendar) send an RRULE
    // whose UNTIL is before DTSTART, which makes the rule yield nothing; keep the DTSTART date.
    const start = event.startDate;
    if (produced === 0 && start && inRange(dateOf(start), feed)) {
      out.push(toEvent(event, vevent, start, event.endDate, categories, ctx));
    }
  }
  return out;
}

function toEvent(
  event: ICAL.Event,
  vevent: ICAL.Component,
  start: ICAL.Time,
  end: ICAL.Time | null,
  categories: string[],
  ctx: AdapterContext,
  master: ICAL.Component = vevent,
): EventInput {
  const allDay = start.isDate;
  const startsAt = allDay ? dateOf(start) : start.toJSDate().toISOString();
  let endsAt: string | null = null;
  if (end) {
    if (allDay) {
      // DTEND of an all day event is the day after; keep an inclusive last day only for multi day.
      const last = end.clone();
      last.adjust(-1, 0, 0, 0);
      endsAt = dateOf(last) > startsAt ? dateOf(last) : null;
    } else {
      endsAt = end.toJSDate().toISOString();
    }
  }

  const uid = event.uid || String(master.getFirstPropertyValue("uid") ?? "");
  const htmlDescription =
    stringProp(vevent, "description") ??
    stringProp(vevent, "x-alt-desc") ??
    stringProp(master, "x-alt-desc");
  // X- properties are not unescaped by ical.js, so "\," and "\n" arrive literally. Some feeds
  // also backslash quotes, which iCal never asks for ("\"Artlady\"").
  const description = htmlToText(
    htmlDescription?.replace(/\\n/gi, "\n").replace(/\\([,;"'\\])/g, "$1") ?? null,
  );
  const location = stringProp(vevent, "location")?.replace(/\s+/g, " ") ?? null;
  const rrule = master.getFirstProperty("rrule");
  const status = String(vevent.getFirstPropertyValue("status") ?? "").toUpperCase();
  const url = stringProp(vevent, "url") ?? stringProp(master, "url");

  const base = blankEvent({
    source_event_key: `${uid}@${startsAt}`,
    // My Calendar double-encodes entities in SUMMARY ("&amp;amp;"), so decode twice.
    title: decodeTitle(decodeTitle(event.summary ?? "")) || "(untitled)",
    starts_at: startsAt,
    extraction_method: "feed",
  });
  const result: EventInput = {
    ...base,
    series_key: rrule ? seriesKey(uid, ctx) : null,
    description,
    categories,
    ends_at: endsAt,
    all_day: allDay,
    timezone: allDay
      ? null
      : start.zone?.tzid && start.zone.tzid !== "floating"
        ? start.zone.tzid
        : null,
    recurrence_rule: rrule ? (rrule.getFirstValue()?.toString() ?? null) : null,
    status: status === "CANCELLED" ? "cancelled" : "scheduled",
    ...splitLocation(location),
    ...extractAge(event.summary ?? "", description, categories),
    duration_minutes: durationMinutes(startsAt, endsAt),
    source_url: url ? safeUrl(url) : null,
  };
  return applyDefaultVenue(result, ctx.source);
}

/**
 * Some feeds pack venue and street address into LOCATION ("Hyde Park Library 2 Main St Hyde Park
 * New York 12538"). When the text ends in a ZIP code and has a house number after a name, split
 * it there. Otherwise the whole text stays the venue name. Nothing is added or guessed.
 */
export function splitLocation(location: string | null): {
  venue_name: string | null;
  address?: string;
} {
  if (!location) return { venue_name: null };
  const m = /^(.*\D)\s+(\d+[A-Za-z]?\s+\D.*\b\d{5}(?:-\d{4})?)$/.exec(location);
  if (!m?.[1] || !m[2] || m[1].includes(",")) return { venue_name: location };
  return { venue_name: m[1].trim(), address: m[2].trim() };
}

/** My Calendar UIDs look like "<occurrence group>-<event id>"; the event id ties a series together. */
function seriesKey(uid: string, ctx: AdapterContext): string {
  const myCalendar = ctx.source.month_params ? uid.match(/^\d+-(\d+)$/) : null;
  return myCalendar ? `event-${myCalendar[1]}` : uid;
}

function readCategories(vevent: ICAL.Component): string[] {
  const values = vevent
    .getAllProperties("categories")
    .flatMap((p) => p.getValues().map((v) => String(v)));
  return [
    ...new Set(
      values
        .flatMap((v) => v.split(","))
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
}

function stringProp(component: ICAL.Component, name: string): string | null {
  const value = component.getFirstPropertyValue(name);
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
}

function dateOf(time: ICAL.Time): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${time.year}-${pad(time.month)}-${pad(time.day)}`;
}

function inRange(day: string, feed: Feed): boolean {
  return day >= feed.from && day <= feed.to;
}

function safeUrl(text: string): string | null {
  try {
    return new URL(text.replace(/\s+/g, "")).toString();
  } catch {
    return null;
  }
}

const maxDate = (a: string, b: string) => (a > b ? a : b);
const minDate = (a: string, b: string) => (a < b ? a : b);
