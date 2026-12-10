import * as cheerio from "cheerio";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes } from "../events/text.ts";
import { zonedToUtc } from "../events/time.ts";
import { parseMonthDay, parseTimeRange } from "../events/time-text.ts";
import type { Adapter, AdapterContext } from "./types.ts";
import { matchesCategories } from "./types.ts";

/**
 * LibraryMarket "LibraryCalendar" sites (name.librarycalendar.com, Drupal). Reads the list view
 * (/events/list), 24 events a page, keeping any filters in the url, such as
 * ?age_groups[1]=1&age_groups[261]=261 for the youngest age groups. Detail pages are never read:
 * the list already has title, day, time, room, branch, program type and age groups.
 */
export const libraryMarketAdapter: Adapter = async (ctx) => {
  const events = new Map<string, EventInput>();
  const notes: string[] = [];
  let httpStatus: number | null = null;
  for (let page = 0; page < ctx.source.max_pages; page++) {
    const url = new URL(ctx.source.url);
    if (page > 0) url.searchParams.set("page", String(page));
    const result = await ctx.fetcher.get(url.toString(), { accept: "text/html" });
    httpStatus ??= result.status;
    const parsed = parseLibraryMarketList(result.body, ctx, url.origin);
    notes.push(...parsed.notes);
    for (const e of parsed.events) events.set(e.source_event_key, e);
    const lastDay = parsed.events.at(-1)?.starts_at.slice(0, 10);
    if (parsed.events.length === 0 || !parsed.hasNext || (lastDay && lastDay > ctx.toDate)) break;
  }
  return { events: [...events.values()], httpStatus, notes };
};

/**
 * LibraryMarket age groups carry their range in brackets: "Early Childhood (Birth - 2)",
 * "Preschool (3-5)". When every group has one, the event's range is their union. Groups without
 * numbers ("Families", "Everyone") leave it to the title and categories.
 */
export function ageGroupRange(
  groups: string[],
): Pick<EventInput, "age_min_months" | "age_max_months" | "age_text"> | null {
  if (groups.length === 0) return null;
  const ranges: [number, number][] = [];
  for (const g of groups) {
    const m = /\((birth|\d{1,2})\s*-\s*(\d{1,2})\)/i.exec(g);
    if (!m) return null;
    const low = /birth/i.test(m[1] as string) ? 0 : Number(m[1]);
    ranges.push([low * 12, (Number(m[2]) + 1) * 12 - 1]);
  }
  return {
    age_min_months: Math.min(...ranges.map((r) => r[0])),
    age_max_months: Math.max(...ranges.map((r) => r[1])),
    age_text: groups.join(", "),
  };
}

export function parseLibraryMarketList(
  html: string,
  ctx: AdapterContext,
  origin: string,
): { events: EventInput[]; notes: string[]; hasNext: boolean } {
  const $ = cheerio.load(html);
  const events: EventInput[] = [];
  const notes: string[] = [];
  const tz = ctx.settings.timezone;
  $(".lc-event--list").each((_, el) => {
    const card = $(el);
    const link = card.find("a.lc-event__link").first();
    const title = decodeTitle(link.text());
    const href = link.attr("href") ?? "";
    const when = card.find(".lc-list-event-info-item--date").text().replace(/\s+/g, " ").trim();
    const day = parseMonthDay(when, ctx.fromDate);
    if (!title || !day || !href) {
      notes.push("skipped a listing without a title, date or link");
      return;
    }
    if (day < ctx.fromDate || day > ctx.toDate) return;
    const times = /all day/i.test(when) ? null : parseTimeRange(when.replace(/^.*?\d{4}/, ""));
    const startsAt = times ? zonedToUtc(day, times.start, tz) : day;
    const endsAt = times?.end ? zonedToUtc(day, times.end, tz) : null;

    const terms = (label: string) =>
      card
        .find(`.${label}`)
        .parent()
        .clone()
        .children()
        .remove()
        .end()
        .text()
        .split(",")
        .map((t) => t.replace(/\s+/g, " ").trim())
        .filter(Boolean);
    const programTypes = terms("lc-list-event-program-type-label");
    const ageGroups = terms("lc-list-event-age-group-label");
    const location = card.find(".lc-list-event-location").text().replace(/\s+/g, " ").trim();
    const branch = location.split(/ at /).at(-1) ?? null;
    const categories = [...programTypes, ...ageGroups];
    if (!matchesCategories(categories, ctx.source.categories)) return;

    const event: EventInput = {
      ...blankEvent({
        source_event_key: href.replace(/^.*\//, ""),
        title,
        starts_at: startsAt,
        extraction_method: "html",
      }),
      categories,
      ends_at: endsAt && endsAt > startsAt ? endsAt : null,
      all_day: /all day/i.test(when) ? true : null,
      venue_name: location || null,
      town: ctx.source.default_venue?.town ?? null,
      ...(ageGroupRange(ageGroups) ?? extractAge(title, null, categories)),
      duration_minutes: durationMinutes(startsAt, endsAt),
      source_url: new URL(href, origin).toString(),
    };
    if (branch && /virtual|online/i.test(branch)) event.venue_name = "Online";
    events.push(event);
  });
  const hasNext = $('a[rel="next"], .pager__item--next a').length > 0;
  return { events, notes, hasNext };
}
