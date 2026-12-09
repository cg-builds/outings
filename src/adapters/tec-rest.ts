import { z } from "zod";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes, htmlToText, parseCost } from "../events/text.ts";
import type { Adapter, AdapterContext } from "./types.ts";
import { applyDefaultVenue, matchesCategories } from "./types.ts";

const MAX_PAGES = 30;
const PER_PAGE = 50;

// Only the fields we read. The Events Calendar returns many more.
const venueSchema = z
  .object({
    venue: z.string().optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    stateprovince: z.string().optional(),
    zip: z.string().optional(),
  })
  .passthrough();

const tecEventSchema = z
  .object({
    id: z.number(),
    url: z.string(),
    title: z.string(),
    description: z.string().nullable().optional(),
    image: z.union([z.literal(false), z.object({ url: z.string() }).passthrough()]).optional(),
    all_day: z.boolean(),
    start_date: z.string(),
    end_date: z.string().nullable().optional(),
    utc_start_date: z.string(),
    utc_end_date: z.string().nullable().optional(),
    timezone: z.string().nullable().optional(),
    cost: z.string().nullable().optional(),
    categories: z.array(z.object({ name: z.string() }).passthrough()).default([]),
    venue: z.union([z.array(z.unknown()), venueSchema]).optional(),
    website: z.string().nullable().optional(),
    status: z.string().optional(),
  })
  .passthrough();

const pageSchema = z
  .object({
    events: z.array(z.unknown()),
    next_rest_url: z.string().optional(),
    total: z.number().optional(),
  })
  .passthrough();

/**
 * Any WordPress site running The Events Calendar, through its public REST API
 * (/wp-json/tribe/events/v1/events). Follows next_rest_url page by page.
 */
export const tecRestAdapter: Adapter = async (ctx) => {
  const first = new URL(ctx.source.url);
  first.searchParams.set("per_page", String(PER_PAGE));
  first.searchParams.set("start_date", `${ctx.fromDate} 00:00:00`);
  first.searchParams.set("end_date", `${ctx.toDate} 23:59:59`);

  const events: EventInput[] = [];
  const notes: string[] = [];
  let httpStatus: number | null = null;
  let next: string | undefined = first.toString();

  for (let page = 1; next && page <= MAX_PAGES; page++) {
    const result = await ctx.fetcher.get(next, { accept: "application/json" });
    httpStatus ??= result.status;
    const parsed = pageSchema.safeParse(JSON.parse(result.body));
    if (!parsed.success) throw new Error(`page ${page} is not an Events Calendar response`);
    for (const raw of parsed.data.events) {
      const item = tecEventSchema.safeParse(raw);
      if (!item.success) {
        notes.push(`skipped an event the API described in an unexpected shape`);
        continue;
      }
      const event = toEvent(item.data, ctx);
      if (event && matchesCategories(event.categories, ctx.source.categories)) events.push(event);
    }
    next = parsed.data.next_rest_url;
    if (page === MAX_PAGES && next) notes.push(`stopped after ${MAX_PAGES} pages`);
  }
  return { events, httpStatus, notes };
};

function toEvent(e: z.infer<typeof tecEventSchema>, ctx: AdapterContext): EventInput | null {
  const startsAt = e.all_day ? e.start_date.slice(0, 10) : utcIso(e.utc_start_date);
  let endsAt: string | null = null;
  if (e.all_day) {
    const lastDay = e.end_date?.slice(0, 10) ?? null;
    endsAt = lastDay && lastDay > startsAt ? lastDay : null;
  } else if (e.utc_end_date) {
    endsAt = utcIso(e.utc_end_date);
  }
  if (!startsAt) return null;

  const description = htmlToText(e.description);
  const title = decodeTitle(e.title);
  const costText = e.cost?.trim() ? decodeTitle(e.cost) : null;
  const venue = Array.isArray(e.venue) ? null : e.venue;
  const address = venue
    ? [venue.address, venue.city, [venue.stateprovince, venue.zip].filter(Boolean).join(" ")]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join(", ") || null
    : null;

  const result: EventInput = {
    ...blankEvent({
      source_event_key: String(e.id),
      title: title || "(untitled)",
      starts_at: startsAt,
      extraction_method: "feed",
    }),
    description,
    image_url: (e.image ? e.image.url : null) || null,
    categories: e.categories.map((c) => decodeTitle(c.name)),
    ends_at: endsAt,
    all_day: e.all_day,
    timezone: e.timezone ?? null,
    venue_name: venue?.venue ? decodeTitle(venue.venue) : null,
    address,
    town: venue?.city?.trim() || null,
    cost_text: costText,
    ...parseCost(costText),
    ...extractAge(
      title,
      description,
      e.categories.map((c) => decodeTitle(c.name)),
    ),
    duration_minutes: durationMinutes(startsAt, endsAt),
    source_url: e.url,
  };
  return applyDefaultVenue(result, ctx.source);
}

/** "2026-12-09 15:30:00" (UTC) to "2026-12-09T15:30:00.000Z". */
function utcIso(text: string): string {
  const date = new Date(`${text.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) throw new Error(`cannot read the date "${text}"`);
  return date.toISOString();
}
