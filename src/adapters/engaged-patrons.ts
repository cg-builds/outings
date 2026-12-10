import * as cheerio from "cheerio";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { decodeTitle, durationMinutes } from "../events/text.ts";
import { zonedToUtc } from "../events/time.ts";
import { parseMonthDay, parseTimeRange } from "../events/time-text.ts";
import type { Adapter, AdapterContext } from "./types.ts";
import { applyDefaultVenue } from "./types.ts";

/** The site id from any Engaged Patrons address (EventsCalendar.cfm?SiteID=3635). */
export function engagedPatronsSiteId(url: string): string {
  const u = new URL(url);
  const id = u.searchParams.get("SiteID") ?? u.searchParams.get("siteid");
  if (!id || !/^\d+$/.test(id)) {
    throw new Error("Engaged Patrons url needs the library's SiteID, like ...?SiteID=3635");
  }
  return id;
}

/**
 * Engaged Patrons library calendars (engagedpatrons.org). The full calendar page needs a
 * browser, but the site serves a small upcoming events list that libraries embed on their own
 * pages (miniEventsList.cfm). That list gives title, day, time and a link, nothing else; the
 * library is the venue (default_venue). It covers the next few days, so a daily sync keeps up.
 */
export const engagedPatronsAdapter: Adapter = async (ctx) => {
  const siteId = engagedPatronsSiteId(ctx.source.url);
  const url = `https://engagedpatrons.org/miniEventsList.cfm?siteid=${siteId}&cfoutputMaxRows=100&showBranch=0`;
  const result = await ctx.fetcher.get(url, { accept: "text/html" });
  const { events, notes } = parseEngagedPatrons(result.body, ctx);
  return { events, httpStatus: result.status, notes };
};

export function parseEngagedPatrons(
  html: string,
  ctx: AdapterContext,
): { events: EventInput[]; notes: string[] } {
  const $ = cheerio.load(html);
  const events: EventInput[] = [];
  const notes: string[] = [];
  $("a.EventTitle").each((_, el) => {
    const link = $(el);
    const title = decodeTitle(link.text());
    const href = link.attr("href") ?? "";
    const sourceUrl = href.startsWith("//") ? `https:${href}` : href;
    // The day and time follow the link inside the same block: "Thursday, Dec. 10, 10am-3pm".
    const when = link.parent().text().replace(link.text(), " ").replace(/\s+/g, " ").trim();
    const day = parseMonthDay(when, ctx.fromDate);
    if (!title || !day) {
      notes.push("skipped a listing without a readable date");
      return;
    }
    if (day < ctx.fromDate || day > ctx.toDate) return;
    const times = parseTimeRange(when.replace(/^[^,]*,[^,]*,/, ""));
    const tz = ctx.settings.timezone;
    const startsAt = times ? zonedToUtc(day, times.start, tz) : day;
    const endsAt = times?.end ? zonedToUtc(day, times.end, tz) : null;
    const key = new URL(sourceUrl, "https://engagedpatrons.org/").searchParams;
    const event: EventInput = {
      ...blankEvent({
        source_event_key: `${key.get("EventID") ?? title}-${key.get("PK") ?? day}`,
        title,
        starts_at: startsAt,
        extraction_method: "html",
      }),
      ends_at: endsAt && endsAt > startsAt ? endsAt : null,
      ...extractAge(title, null, []),
      duration_minutes: durationMinutes(startsAt, endsAt),
      source_url: /^https:\/\//.test(sourceUrl) ? sourceUrl : null,
    };
    events.push(applyDefaultVenue(event, ctx.source));
  });
  return { events, notes };
}
