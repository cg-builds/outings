import { z } from "zod";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes, parseCost } from "../events/text.ts";
import type { Adapter, AdapterContext } from "./types.ts";

const API = "https://www.eventbriteapi.com/v3";
const MAX_PAGES = 10;
/** The secret holding a private token from eventbrite.com/platform/api-keys. */
export const EVENTBRITE_SECRET = "api:eventbrite";

const dateSchema = z.object({ utc: z.string(), local: z.string().optional() }).passthrough();
const eventSchema = z
  .object({
    id: z.string(),
    name: z.object({ text: z.string().nullable() }).passthrough(),
    description: z.object({ text: z.string().nullable() }).passthrough().nullable().optional(),
    url: z.string(),
    start: dateSchema,
    end: dateSchema.nullable().optional(),
    status: z.string().optional(),
    is_free: z.boolean().optional(),
    online_event: z.boolean().optional(),
    logo: z.object({ url: z.string().nullable() }).passthrough().nullable().optional(),
    venue: z
      .object({
        name: z.string().nullable().optional(),
        address: z
          .object({
            city: z.string().nullable().optional(),
            latitude: z.string().nullable().optional(),
            longitude: z.string().nullable().optional(),
            localized_address_display: z.string().nullable().optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

const pageSchema = z
  .object({
    events: z.array(z.unknown()),
    pagination: z
      .object({ has_more_items: z.boolean(), continuation: z.string().optional() })
      .passthrough(),
  })
  .passthrough();

/**
 * Eventbrite, one organizer at a time (public event search was removed from the API in 2019).
 * organizer_ids come from organizer page addresses (eventbrite.com/o/name-12345678). Needs a
 * private token saved as the secret "api:eventbrite", sent as a header and never logged. Keep
 * the source disabled until the token is saved.
 */
export const eventbriteAdapter: Adapter = async (ctx) => {
  const token = ctx.secret?.(EVENTBRITE_SECRET);
  if (!token) {
    throw new Error(
      `no Eventbrite token saved; run: npm run secret -- set ${EVENTBRITE_SECRET} (or set enabled: false)`,
    );
  }
  const events: EventInput[] = [];
  const notes: string[] = [];
  let httpStatus: number | null = null;
  for (const organizer of ctx.source.organizer_ids ?? []) {
    let continuation: string | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = new URL(`${API}/organizers/${organizer}/events/`);
      url.searchParams.set("status", "live");
      url.searchParams.set("order_by", "start_asc");
      url.searchParams.set("expand", "venue");
      if (continuation) url.searchParams.set("continuation", continuation);
      const result = await ctx.fetcher.get(url.toString(), {
        accept: "application/json",
        publicApi: true,
        headers: { Authorization: `Bearer ${token}` },
      });
      httpStatus ??= result.status;
      const parsed = pageSchema.safeParse(JSON.parse(result.body));
      if (!parsed.success) throw new Error("Eventbrite answered in an unexpected shape");
      for (const raw of parsed.data.events) {
        const item = eventSchema.safeParse(raw);
        if (!item.success) {
          notes.push("skipped an event Eventbrite described in an unexpected shape");
          continue;
        }
        const event = toEvent(item.data, ctx);
        if (event) events.push(event);
      }
      continuation = parsed.data.pagination.continuation;
      if (!parsed.data.pagination.has_more_items || !continuation) break;
    }
  }
  return { events, httpStatus, notes };
};

function iso(text: string | undefined): string | null {
  if (!text) return null;
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function toEvent(e: z.infer<typeof eventSchema>, ctx: AdapterContext): EventInput | null {
  const startsAt = iso(e.start.utc);
  const title = decodeTitle(e.name.text ?? "");
  if (!startsAt || !title) return null;
  const day = startsAt.slice(0, 10);
  if (day < ctx.fromDate || day > ctx.toDate) return null;
  const endsAt = iso(e.end?.utc);
  const description = e.description?.text?.trim() || null;
  const address = e.venue?.address;
  const lat = Number(address?.latitude);
  const lng = Number(address?.longitude);
  const costText = e.is_free === true ? "Free" : null;
  return {
    ...blankEvent({
      source_event_key: e.id,
      title,
      starts_at: startsAt,
      extraction_method: "feed",
    }),
    description,
    image_url: e.logo?.url && /^https:\/\//.test(e.logo.url) ? e.logo.url : null,
    ends_at: endsAt && endsAt > startsAt ? endsAt : null,
    status: /cancel/i.test(e.status ?? "") ? "cancelled" : "scheduled",
    venue_name: e.online_event ? "Online" : (e.venue?.name ?? null),
    address: address?.localized_address_display ?? null,
    town: address?.city ?? null,
    lat: address?.latitude && Number.isFinite(lat) ? lat : null,
    lng: address?.longitude && Number.isFinite(lng) ? lng : null,
    cost_text: costText,
    ...parseCost(costText),
    ...extractAge(title, description, []),
    registration_url: /^https:\/\//.test(e.url) ? e.url : null,
    duration_minutes: durationMinutes(startsAt, endsAt),
    source_url: /^https:\/\//.test(e.url) ? e.url : null,
  };
}
