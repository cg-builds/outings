import * as cheerio from "cheerio";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes, htmlToText } from "../events/text.ts";
import { zonedToUtc } from "../events/time.ts";
import { parseTimeRange } from "../events/time-text.ts";
import type { Adapter, AdapterContext } from "./types.ts";
import { applyDefaultVenue } from "./types.ts";

/**
 * Squarespace event pages (many small museums and historic sites). Squarespace's robots.txt
 * asks bots not to use ?format=json or ?format=ical, so this reads the plain events page. Each
 * listing carries a Google Calendar link with exact UTC start and end times, which wins over the
 * printed times when present.
 */
export const squarespaceAdapter: Adapter = async (ctx) => {
  const result = await ctx.fetcher.get(ctx.source.url, { accept: "text/html" });
  const { events, notes } = parseSquarespaceEvents(result.body, ctx);
  return { events, httpStatus: result.status, notes };
};

/** "20261212T160000Z" to an ISO instant. */
function compactUtc(text: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(text);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z` : null;
}

export function parseSquarespaceEvents(
  html: string,
  ctx: AdapterContext,
): { events: EventInput[]; notes: string[] } {
  const $ = cheerio.load(html);
  const origin = new URL(ctx.source.url).origin;
  const events: EventInput[] = [];
  const notes: string[] = [];
  const tz = ctx.settings.timezone;
  $("article.eventlist-event").each((_, el) => {
    const card = $(el);
    if (card.hasClass("eventlist-event--past")) return;
    const link = card.find("a.eventlist-title-link").first();
    const title = decodeTitle(link.text());
    const href = link.attr("href") ?? "";
    const day = card.find("time.event-date").first().attr("datetime") ?? null;
    if (!title || !href || !day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      notes.push("skipped a listing without a title, date or link");
      return;
    }

    let startsAt: string = day;
    let endsAt: string | null = null;
    const gcal = card.find('a[href*="google.com/calendar"]').attr("href");
    const dates = gcal ? new URL(gcal).searchParams.get("dates") : null;
    const [gStart, gEnd] = (dates ?? "").split("/").map(compactUtc);
    if (gStart) {
      startsAt = gStart;
      endsAt = gEnd ?? null;
    } else {
      const start = card
        .find("time.event-time-localized-start, time.event-time-12hr-start")
        .first();
      const end = card.find("time.event-time-localized-end, time.event-time-12hr-end").first();
      const range =
        parseTimeRange(`${start.text()} - ${end.text()}`) ?? parseTimeRange(start.text());
      if (range) {
        startsAt = zonedToUtc(day, range.start, tz);
        const endDay = end.attr("datetime") ?? day;
        endsAt = range.end ? zonedToUtc(endDay, range.end, tz) : null;
      }
    }
    const shown = startsAt.includes("T") ? startsAt.slice(0, 10) : startsAt;
    if (shown > ctx.toDate || (endsAt ?? startsAt).slice(0, 10) < ctx.fromDate) return;

    const addressItem = card.find(".eventlist-meta-address").first();
    const mapHref = addressItem.find("a").attr("href");
    const address = mapHref
      ? (new URL(mapHref).searchParams
          .get("q")
          ?.replace(/\s+United States$/, "")
          .trim() ?? null)
      : null;
    addressItem.find("a").remove();
    const venue = decodeTitle(addressItem.text()) || null;
    const description = htmlToText(card.find(".eventlist-excerpt").html());
    const image = card.find("img").first().attr("data-src") ?? null;

    const event: EventInput = {
      ...blankEvent({
        source_event_key: href.replace(/\/$/, "").replace(/^.*\//, ""),
        title,
        starts_at: startsAt,
        extraction_method: "html",
      }),
      description,
      image_url: image && /^https:\/\//.test(image) ? image : null,
      ends_at: endsAt && endsAt > startsAt ? endsAt : null,
      venue_name: venue,
      address,
      town: address?.match(/,\s*([^,]+),\s*[A-Z]{2}\b/)?.[1]?.trim() ?? null,
      ...extractAge(title, description, []),
      duration_minutes: durationMinutes(startsAt, endsAt),
      source_url: new URL(href, origin).toString(),
    };
    events.push(applyDefaultVenue(event, ctx.source));
  });
  return { events, notes };
}
