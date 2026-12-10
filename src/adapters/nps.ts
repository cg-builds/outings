import { z } from "zod";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes, htmlToText, parseCost } from "../events/text.ts";
import { zonedToUtc } from "../events/time.ts";
import { parseTimeRange } from "../events/time-text.ts";
import type { Adapter, AdapterContext } from "./types.ts";

const API = "https://developer.nps.gov/api/v1/events";
const PAGE_SIZE = 50;
const MAX_PAGES = 10;
/** The secret holding the free key from nps.gov/subjects/developer. */
export const NPS_SECRET = "api:nps";

const npsEventSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    description: z.string().nullable().optional(),
    location: z.string().nullable().optional(),
    latitude: z.string().nullable().optional(),
    longitude: z.string().nullable().optional(),
    isallday: z.string().optional(),
    isfree: z.string().optional(),
    feeinfo: z.string().nullable().optional(),
    isregresrequired: z.string().optional(),
    regresurl: z.string().nullable().optional(),
    infourl: z.string().nullable().optional(),
    sitecode: z.string().optional(),
    parkfullname: z.string().nullable().optional(),
    types: z.array(z.string()).default([]),
    tags: z.array(z.string()).default([]),
    dates: z.array(z.string()).default([]),
    times: z
      .array(z.object({ timestart: z.string(), timeend: z.string().optional() }).passthrough())
      .default([]),
    images: z.array(z.object({ url: z.string() }).passthrough()).default([]),
  })
  .passthrough();

const pageSchema = z.object({ total: z.string(), data: z.array(z.unknown()) }).passthrough();

/**
 * National Park Service events through its official API (developer.nps.gov). Needs a free key,
 * saved as the secret "api:nps" and sent in the X-Api-Key header, so it never lands in a url,
 * cache file or log. One row per date and time slot inside the window.
 */
export const npsAdapter: Adapter = async (ctx) => {
  const key = ctx.secret?.(NPS_SECRET);
  if (!key) {
    throw new Error(
      `no NPS API key saved; get a free one at nps.gov/subjects/developer and run: npm run secret -- set ${NPS_SECRET}`,
    );
  }
  const codes = ctx.source.park_codes ?? [];
  const events: EventInput[] = [];
  const notes: string[] = [];
  let httpStatus: number | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = new URL(API);
    url.searchParams.set("parkCode", codes.join(","));
    url.searchParams.set("dateStart", ctx.fromDate);
    url.searchParams.set("dateEnd", ctx.toDate);
    url.searchParams.set("pageSize", String(PAGE_SIZE));
    url.searchParams.set("pageNumber", String(page));
    const result = await ctx.fetcher.get(url.toString(), {
      accept: "application/json",
      publicApi: true,
      headers: { "X-Api-Key": key },
    });
    httpStatus ??= result.status;
    const parsed = pageSchema.safeParse(JSON.parse(result.body));
    if (!parsed.success) throw new Error("the NPS API answered in an unexpected shape");
    for (const raw of parsed.data.data) {
      const item = npsEventSchema.safeParse(raw);
      if (!item.success) {
        notes.push("skipped an event the API described in an unexpected shape");
        continue;
      }
      if (item.data.sitecode && codes.length > 0 && !codes.includes(item.data.sitecode)) continue;
      events.push(...toEvents(item.data, ctx));
    }
    if (page * PAGE_SIZE >= Number(parsed.data.total) || parsed.data.data.length === 0) break;
  }
  return { events, httpStatus, notes };
};

function httpsUrl(text: string | null | undefined, base = "https://www.nps.gov"): string | null {
  if (!text?.trim()) return null;
  try {
    const u = new URL(text.trim(), base);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export function toEvents(e: z.infer<typeof npsEventSchema>, ctx: AdapterContext): EventInput[] {
  const tz = ctx.settings.timezone;
  const title = decodeTitle(e.title);
  const description = htmlToText(e.description);
  const free = e.isfree === "true";
  const costText = e.feeinfo?.trim() ? decodeTitle(e.feeinfo) : free ? "Free" : null;
  const lat = Number(e.latitude);
  const lng = Number(e.longitude);
  const hasPoint = e.latitude && e.longitude && Number.isFinite(lat) && Number.isFinite(lng);
  const categories = [...e.types, ...e.tags];
  const base = {
    title,
    description,
    image_url: httpsUrl(e.images[0]?.url),
    categories,
    venue_name: e.parkfullname ? decodeTitle(e.parkfullname) : null,
    address: e.location?.trim() ? decodeTitle(e.location) : null,
    lat: hasPoint ? lat : null,
    lng: hasPoint ? lng : null,
    cost_text: costText,
    // isfree is the API's own yes or no, so it settles fee words parseCost can't read.
    ...(free ? { cost_type: "free" as const, cost_amount_cents: null } : parseCost(costText)),
    ...extractAge(title, description, categories),
    registration: e.isregresrequired === "true" ? ("required" as const) : null,
    registration_url: e.isregresrequired === "true" ? httpsUrl(e.regresurl) : null,
    source_url: httpsUrl(e.infourl) ?? httpsUrl(e.regresurl),
    series_key: e.id,
  };

  const out: EventInput[] = [];
  const days = [...new Set(e.dates)].filter((d) => d >= ctx.fromDate && d <= ctx.toDate);
  const slots = e.isallday === "true" || e.times.length === 0 ? [null] : e.times;
  for (const day of days) {
    for (const slot of slots) {
      const range = slot ? parseTimeRange(`${slot.timestart} - ${slot.timeend ?? ""}`) : null;
      const startsAt = range ? zonedToUtc(day, range.start, tz) : day;
      const endsAt = range?.end ? zonedToUtc(day, range.end, tz) : null;
      out.push({
        ...blankEvent({
          source_event_key: `${e.id}-${day}${range ? `-${range.start}` : ""}`,
          title,
          starts_at: startsAt,
          extraction_method: "feed",
        }),
        ...base,
        ends_at: endsAt && endsAt > startsAt ? endsAt : null,
        all_day: e.isallday === "true" ? true : null,
        timezone: range ? tz : null,
        duration_minutes: durationMinutes(startsAt, endsAt),
      });
    }
  }
  return out;
}
