import * as cheerio from "cheerio";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes, parseCost } from "../events/text.ts";
import { zonedToUtc } from "../events/time.ts";
import { parseMonthDay } from "../events/time-text.ts";
import { FetchError } from "../fetch/polite.ts";
import type { Adapter, AdapterContext } from "./types.ts";

const MAX_PAGES = 6;
const DETAIL_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

interface Card {
  title: string;
  href: string;
  park: string | null;
  day: string;
  summary: string | null;
}

/**
 * New York State Parks events (parks.ny.gov/visit/events). The list is filtered by region
 * (regions: [Taconic, Palisades]) and then by park name (parks: [...]) so only parks within the
 * family's drive are kept. The list gives the day and park; each kept event's own page gives
 * times (from its "add to Google Calendar" link), cost and registration. Detail pages are cached
 * for three days.
 */
export const nysParksAdapter: Adapter = async (ctx) => {
  const regions = ctx.source.regions?.length ? ctx.source.regions : ["Taconic"];
  const wanted = new Set((ctx.source.parks ?? []).map(normalizePark));
  const cards = new Map<string, Card>();
  const notes: string[] = [];
  let httpStatus: number | null = null;

  for (const region of regions) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL("/visit/events", ctx.source.url);
      url.searchParams.set(`region[${region}]`, region);
      if (page > 0) url.searchParams.set("page", String(page));
      const result = await ctx.fetcher.get(url.toString(), { accept: "text/html" });
      httpStatus ??= result.status;
      const found = parseParksList(result.body, ctx.fromDate);
      for (const c of found) {
        if (c.day < ctx.fromDate || c.day > ctx.toDate) continue;
        if (wanted.size > 0 && !(c.park && wanted.has(normalizePark(c.park)))) continue;
        cards.set(c.href, c);
      }
      const last = found.at(-1)?.day;
      if (found.length === 0 || (last && last > ctx.toDate)) break;
    }
  }

  const events: EventInput[] = [];
  for (const card of cards.values()) {
    const detailUrl = new URL(card.href, ctx.source.url).toString();
    let detail: Detail | null = null;
    try {
      const page = await ctx.fetcher.get(detailUrl, {
        accept: "text/html",
        maxAgeMs: DETAIL_MAX_AGE_MS,
      });
      detail = parseParksDetail(page.body);
    } catch (err) {
      if (!(err instanceof FetchError)) throw err;
      notes.push("an event page could not be read; kept the date from the list");
    }
    events.push(toEvent(card, detail, detailUrl, ctx));
  }
  return { events, httpStatus, notes };
};

function normalizePark(name: string): string {
  return decodeTitle(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function parseParksList(html: string, today: string): Card[] {
  const $ = cheerio.load(html);
  const cards: Card[] = [];
  $(".c-card--event").each((_, el) => {
    const card = $(el);
    const link = card.find("a.c-card__title-link").first();
    const href = link.attr("href");
    const title = decodeTitle(link.text());
    const day = parseMonthDay(card.find(".c-card__date-mobile").text(), today);
    if (!href || !title || !day) return;
    cards.push({
      title,
      href,
      park: decodeTitle(card.find(".c-card__eyebrow").first().text()) || null,
      day,
      summary: decodeTitle(card.find(".c-card__summary").text()) || null,
    });
  });
  return cards;
}

interface Detail {
  start: string | null;
  end: string | null;
  timeZone: string | null;
  description: string | null;
  cost: string | null;
  registrationRequired: boolean;
  park: string | null;
}

/** "20261210T100000" (wall clock) to its date and time parts. */
function compactLocal(text: string | undefined): { date: string; time: string } | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?$/.exec(text ?? "");
  if (!m) return null;
  return { date: `${m[1]}-${m[2]}-${m[3]}`, time: m[4] ? `${m[4]}:${m[5]}:${m[6]}` : "" };
}

export function parseParksDetail(html: string): Detail {
  const $ = cheerio.load(html);
  const gcal = $('a[href*="calendar.google.com/calendar/render"]').first().attr("href");
  const params = gcal ? new URL(gcal).searchParams : null;
  const [start, end] = (params?.get("dates") ?? "").split("/");
  const byline = (icon: string) =>
    decodeTitle($(`use[href$="#${icon}"]`).closest(".c-byline").first().text()) || null;
  const registration = $(".c-callout__title")
    .filter((_, el) => /registration/i.test($(el).text()))
    .first()
    .parent()
    .parent()
    .text();
  return {
    start: start ?? null,
    end: end ?? null,
    timeZone: params?.get("ctz") ?? null,
    description: params?.get("details")?.trim() || null,
    cost: byline("money"),
    registrationRequired: /required/i.test(registration),
    park: byline("location"),
  };
}

function toEvent(card: Card, detail: Detail | null, url: string, ctx: AdapterContext): EventInput {
  const tz = detail?.timeZone ?? ctx.settings.timezone;
  const s = compactLocal(detail?.start ?? undefined);
  const e = compactLocal(detail?.end ?? undefined);
  const startsAt = s?.time ? zonedToUtc(s.date, s.time, tz) : (s?.date ?? card.day);
  const endsAt = e?.time && s?.time ? zonedToUtc(e.date, e.time, tz) : null;
  const description = detail?.description ?? card.summary;
  const park = detail?.park ?? card.park;
  return {
    ...blankEvent({
      source_event_key: card.href.replace(/^.*\//, ""),
      title: card.title,
      starts_at: startsAt,
      extraction_method: "html",
    }),
    description,
    ends_at: endsAt && endsAt > startsAt ? endsAt : null,
    timezone: detail?.timeZone ?? null,
    venue_name: park,
    cost_text: detail?.cost ?? null,
    ...parseCost(detail?.cost ?? null),
    ...extractAge(card.title, description, []),
    registration: detail?.registrationRequired ? "required" : null,
    duration_minutes: durationMinutes(startsAt, endsAt),
    source_url: url,
  };
}
