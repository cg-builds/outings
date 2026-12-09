import * as cheerio from "cheerio";
import { z } from "zod";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes, htmlToText, parseCost } from "../events/text.ts";
import { monthsInWindow, zonedToUtc } from "../events/time.ts";
import type { Adapter, AdapterContext } from "./types.ts";
import { applyDefaultVenue } from "./types.ts";

const MAX_PAGES_PER_MONTH = 20;
/** Detail pages change rarely; reuse a cached copy for this long before asking again. */
const DETAIL_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

const listItemSchema = z
  .object({
    id: z.number(),
    slug: z.string().min(1),
    name: z.string().min(1),
    description: z.string().nullable().optional(),
    img: z.string().nullable().optional(),
    StartDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    StartTime: z.string().nullable().optional(),
    EndTime: z.string().nullable().optional(),
    LocationCity: z.string().nullable().optional(),
  })
  .passthrough();

const listPageSchema = z
  .object({
    current_page: z.number(),
    last_page: z.number(),
    // Page 1 is an array; later pages come as an object keyed by position ({"24": {...}}).
    data: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]),
  })
  .passthrough();

export interface DutchessDetail {
  costText: string | null;
  venueName: string | null;
  address: string | null;
  town: string | null;
}

/**
 * destinationdutchess.com. The calendar page loads its events from /show-events (JSON, 24 per
 * page, by month and category). That list has title, date, times, town and description. Cost and
 * full address are only on each event's server rendered page (/event-view/{slug}), so the adapter
 * reads one detail page per event (not per date) and caches it for a few days.
 */
export const dutchessAdapter: Adapter = async (ctx) => {
  const origin = new URL(ctx.source.url).origin;
  const notes: string[] = [];
  let httpStatus: number | null = null;
  const items = new Map<string, z.infer<typeof listItemSchema>>();

  for (const { year, month } of monthsInWindow(ctx.fromDate, ctx.settings.months_ahead)) {
    for (let page = 1; page <= MAX_PAGES_PER_MONTH; page++) {
      const url = new URL("/show-events", origin);
      url.searchParams.set("page", String(page));
      url.searchParams.set("type", ctx.source.category_id ? String(ctx.source.category_id) : "");
      url.searchParams.set("town", "");
      url.searchParams.set("q", "");
      url.searchParams.set("d", "");
      url.searchParams.set("m", String(month));
      url.searchParams.set("y", String(year));
      url.searchParams.set("date", "");
      const result = await ctx.fetcher.get(url.toString(), { accept: "application/json" });
      httpStatus ??= result.status;
      const parsed = listPageSchema.safeParse(JSON.parse(result.body));
      if (!parsed.success) throw new Error("the calendar list is not in the expected shape");
      const entries = Array.isArray(parsed.data.data)
        ? parsed.data.data
        : Object.values(parsed.data.data);
      for (const raw of entries) {
        const item = listItemSchema.safeParse(raw);
        if (!item.success) {
          notes.push("skipped a list entry in an unexpected shape");
          continue;
        }
        if (item.data.StartDate < ctx.fromDate || item.data.StartDate > ctx.toDate) continue;
        items.set(item.data.slug, item.data);
      }
      if (parsed.data.current_page >= parsed.data.last_page) break;
    }
  }

  // One detail page per event id: "45515_2026_12_09" and "45515_2026_12_16" share 45515.
  const details = new Map<string, DutchessDetail | null>();
  for (const item of items.values()) {
    const eventId = seriesOf(item.slug);
    if (details.has(eventId)) continue;
    try {
      const page = await ctx.fetcher.get(`${origin}/event-view/${item.slug}`, {
        accept: "text/html",
        maxAgeMs: DETAIL_MAX_AGE_MS,
      });
      details.set(eventId, parseDetailPage(page.body));
    } catch (err) {
      details.set(eventId, null);
      notes.push(`detail page for "${item.name}" failed: ${(err as Error).message}`);
    }
  }

  const events = [...items.values()].map((item) =>
    toEvent(item, details.get(seriesOf(item.slug)) ?? null, origin, ctx),
  );
  return { events, httpStatus, notes };
};

function seriesOf(slug: string): string {
  return slug.split("_")[0] ?? slug;
}

function toEvent(
  item: z.infer<typeof listItemSchema>,
  detail: DutchessDetail | null,
  origin: string,
  ctx: AdapterContext,
): EventInput {
  const tz = ctx.settings.timezone;
  const startTime = item.StartTime?.trim() || null;
  const endTime = item.EndTime?.trim() || null;
  const startsAt = startTime ? zonedToUtc(item.StartDate, startTime, tz) : item.StartDate;
  let endsAt: string | null = null;
  if (startTime && endTime) {
    const candidate = zonedToUtc(item.StartDate, endTime, tz);
    endsAt = candidate > startsAt ? candidate : null;
  }
  const title = decodeTitle(item.name);
  const description = htmlToText(item.description);
  const costText = detail?.costText ?? null;

  const event: EventInput = {
    ...blankEvent({
      source_event_key: item.slug,
      title,
      starts_at: startsAt,
      extraction_method: "html",
    }),
    series_key: seriesOf(item.slug),
    description,
    image_url: item.img?.trim() ? item.img.trim() : null,
    ends_at: endsAt,
    all_day: null,
    timezone: startTime ? tz : null,
    venue_name: detail?.venueName ?? null,
    address: detail?.address ?? null,
    town: detail?.town ?? (item.LocationCity?.trim() || null),
    cost_text: costText,
    ...parseCost(costText),
    ...extractAge(title, description),
    duration_minutes: durationMinutes(startsAt, endsAt),
    source_url: `${origin}/event-view/${item.slug}`,
  };
  return applyDefaultVenue(event, ctx.source);
}

/** Reads the "Cost:" and "Address:" items from an event page. Missing items stay null. */
export function parseDetailPage(html: string): DutchessDetail {
  const $ = cheerio.load(html);
  const items = new Map<string, cheerio.Cheerio<never>>();
  $(".attraction__info-item").each((_, el) => {
    const label = $(el).children("span").first().text().replace(":", "").trim().toLowerCase();
    if (label) items.set(label, $(el).children("p").first() as cheerio.Cheerio<never>);
  });

  const costEl = items.get("cost");
  const costText = costEl ? costEl.text().replace(/\s+/g, " ").trim() || null : null;

  let venueName: string | null = null;
  let address: string | null = null;
  let town: string | null = null;
  const addressEl = items.get("address");
  if (addressEl) {
    const lines = (addressEl.html() ?? "")
      .split(/<br\s*\/?>/i)
      .map((part) => cheerio.load(`<p>${part}</p>`)("p").text().replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const last = lines.at(-1) ?? "";
    const cityLine = last.match(/^(.+?),\s*[A-Z]{2}\b/);
    if (cityLine) town = cityLine[1]?.trim() ?? null;
    // Name, street, "Town, NY 12601" when there are three or more lines; else no venue name.
    if (lines.length >= 3) {
      venueName = lines[0] ?? null;
      address = lines.slice(1).join(", ");
    } else if (lines.length > 0) {
      address = lines.join(", ");
    }
  }
  return { costText, venueName, address, town };
}
