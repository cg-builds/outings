import { findJsonLdEvents } from "../adapters/jsonld.ts";
import type { AdapterName } from "../config/schema.ts";
import { FetchError, type Fetcher } from "../fetch/polite.ts";

export interface Suggestion {
  adapter: AdapterName;
  url: string;
  /** Extra source options to copy into sources.yaml. */
  options?: Record<string, unknown>;
  /** What was seen, in a few words. */
  why: string;
}

const UNIQUE = <T>(items: T[], key: (t: T) => string): T[] => {
  const seen = new Set<string>();
  return items.filter((i) => (seen.has(key(i)) ? false : (seen.add(key(i)), true)));
};

/**
 * Looks at one page and says which adapter could read the calendar behind it. Reads the page
 * itself and, for WordPress sites, asks The Events Calendar's REST API once. Every request goes
 * through the polite fetcher, so robots.txt and the rate limit apply.
 */
export async function detectSources(fetcher: Fetcher, pageUrl: string): Promise<Suggestion[]> {
  const page = await fetcher.get(pageUrl, { accept: "text/html" });
  const html = page.body;
  const origin = new URL(pageUrl).origin;
  const found: Suggestion[] = [];

  for (const m of html.matchAll(
    /https?:\/\/([a-z0-9-]+)\.libcal\.com\/[^"'\s]*?[?&](?:cid|cal_id)=(\d+)/gi,
  )) {
    found.push({
      adapter: "libcal",
      url: `https://${m[1]}.libcal.com/calendar?cid=${m[2]}`,
      why: "links to a LibCal calendar",
    });
  }
  for (const m of html.matchAll(/https?:\/\/([a-z0-9-]+)\.assabetinteractive\.com/gi)) {
    found.push({
      adapter: "assabet",
      url: `https://${m[1]}.assabetinteractive.com/calendar/`,
      why: "links to an Assabet Interactive calendar",
    });
  }
  for (const m of html.matchAll(/engagedpatrons\.org\/[A-Za-z]+\.cfm\?[^"'\s]*?siteid=(\d+)/gi)) {
    found.push({
      adapter: "engaged-patrons",
      url: `https://engagedpatrons.org/EventsCalendar.cfm?SiteID=${m[1]}`,
      why: "links to an Engaged Patrons calendar",
    });
  }
  for (const m of html.matchAll(/https?:\/\/([a-z0-9-]+)\.librarycalendar\.com/gi)) {
    found.push({
      adapter: "librarymarket",
      url: `https://${m[1]}.librarycalendar.com/events/list`,
      why: "links to a LibraryMarket calendar (its robots.txt may ask bots to stay away)",
    });
  }
  for (const m of html.matchAll(
    /calendar\.google\.com\/calendar\/(?:embed|u\/\d+\/embed)\?[^"'\s]*?src=([^&"'\s]+)/gi,
  )) {
    const id = decodeURIComponent(m[1] as string);
    found.push({
      adapter: "ics",
      url: `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/public/basic.ics`,
      why: "embeds a public Google Calendar",
    });
  }
  if (/my-calendar/i.test(html) && /wp-content|wp-json/i.test(html)) {
    found.push({
      adapter: "ics",
      url: `${origin}/feed/my-calendar-ics/`,
      options: { month_params: true },
      why: "WordPress with the My Calendar plugin",
    });
  }
  if (/squarespace/i.test(html) && /eventlist-event/.test(html)) {
    found.push({ adapter: "squarespace", url: pageUrl, why: "a Squarespace events page" });
  }
  for (const m of html.matchAll(/href="([^"]+\.ics(?:\?[^"]*)?)"|href="(webcal:[^"]+)"/gi)) {
    const link = (m[1] ?? m[2] ?? "").replace(/^webcal:/i, "https:").replace(/&amp;/g, "&");
    try {
      found.push({
        adapter: "ics",
        url: new URL(link, pageUrl).toString(),
        why: "links to an iCal file",
      });
    } catch {
      // A broken link on the page is not a calendar.
    }
  }

  if (/wp-content|wp-json|tribe-events/i.test(html)) {
    const api = `${origin}/wp-json/tribe/events/v1/events`;
    try {
      const r = await fetcher.get(`${api}?per_page=1`, { accept: "application/json" });
      if (/"events"\s*:/.test(r.body))
        found.push({ adapter: "tec-rest", url: api, why: "The Events Calendar REST API answered" });
    } catch (err) {
      if (!(err instanceof FetchError)) throw err;
    }
  }

  const ld = findJsonLdEvents(html).length;
  if (ld > 0)
    found.push({ adapter: "jsonld", url: pageUrl, why: `${ld} schema.org events in the page` });

  return UNIQUE(found, (s) => `${s.adapter} ${s.url}`);
}

/** A sources.yaml entry for a suggestion, ready to paste. */
export function suggestionYaml(s: Suggestion, id: string, name: string): string {
  const lines = [
    `  - id: ${id}`,
    `    name: ${name}`,
    `    adapter: ${s.adapter}`,
    `    url: ${s.url}`,
  ];
  for (const [k, v] of Object.entries(s.options ?? {}))
    lines.push(`    ${k}: ${JSON.stringify(v)}`);
  return lines.join("\n");
}
