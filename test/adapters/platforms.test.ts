import { describe, expect, it } from "vitest";
import { engagedPatronsAdapter, engagedPatronsSiteId } from "../../src/adapters/engaged-patrons.ts";
import { eventbriteAdapter } from "../../src/adapters/eventbrite.ts";
import {
  assabetAdapter,
  findJsonLdEvents,
  isoDurationMinutes,
  jsonLdAdapter,
  readSchemaDate,
  splitAddress,
} from "../../src/adapters/jsonld.ts";
import { libcalAdapter, libcalIcalUrl } from "../../src/adapters/libcal.ts";
import { ageGroupRange, libraryMarketAdapter } from "../../src/adapters/librarymarket.ts";
import { npsAdapter } from "../../src/adapters/nps.ts";
import { nysParksAdapter, parseParksDetail } from "../../src/adapters/nys-parks.ts";
import { squarespaceAdapter } from "../../src/adapters/squarespace.ts";
import type { AdapterOutput } from "../../src/adapters/types.ts";
import { type EventInput, eventInputSchema } from "../../src/events/model.ts";
import type { Fetcher, GetOptions } from "../../src/fetch/polite.ts";
import { FixtureFetcher, fixture, makeContext, makeSource } from "../helpers.ts";

/** Every event an adapter returns must pass the same check sync applies. */
function valid(out: AdapterOutput): EventInput[] {
  return out.events.map((e) => eventInputSchema.parse(e));
}

const redHook = {
  name: "Red Hook Public Library",
  address: "7444 S Broadway, Red Hook, NY 12571",
  town: "Red Hook",
};

describe("jsonld helpers", () => {
  it("reads dates with door times, offsets and plain dates", () => {
    expect(readSchemaDate("2026-12-01", "16:00:00", "America/New_York")).toBe(
      "2026-12-01T21:00:00.000Z",
    );
    expect(readSchemaDate("2026-12-01T10:00:00-05:00", null, "America/New_York")).toBe(
      "2026-12-01T15:00:00.000Z",
    );
    expect(readSchemaDate("2026-12-01T10:00", null, "America/New_York")).toBe(
      "2026-12-01T15:00:00.000Z",
    );
    expect(readSchemaDate("2026-12-01", null, "America/New_York")).toBe("2026-12-01");
    expect(readSchemaDate("soon", null, "America/New_York")).toBeNull();
  });

  it("reads durations and splits library addresses", () => {
    expect(isoDurationMinutes("PT7200S")).toBe(120);
    expect(isoDurationMinutes("PT1H30M")).toBe(90);
    expect(isoDurationMinutes("nope")).toBeNull();
    expect(splitAddress("Red Hook Public Library, 7444 S Broadway, Red Hook, NY, 12571")).toEqual({
      venue: "Red Hook Public Library",
      address: "7444 S Broadway, Red Hook, NY, 12571",
      town: "Red Hook",
    });
  });

  it("keeps a room and building out of the street address", () => {
    expect(
      splitAddress(
        "Miss Julie's Project Room, Pleasant Valley Library, 1584 Main St, Pleasant Valley, NY, 12569",
      ),
    ).toEqual({
      venue: "Miss Julie's Project Room, Pleasant Valley Library",
      address: "1584 Main St, Pleasant Valley, NY, 12569",
      town: "Pleasant Valley",
    });
  });

  it("finds events in @graph blocks and skips broken blocks", () => {
    const html = `<script type="application/ld+json">{"@graph":[{"@type":"WebPage"},{"@type":"ChildrensEvent","name":"A"}]}</script>
      <script type="application/ld+json">{ broken</script>`;
    expect(findJsonLdEvents(html).map((e) => e.name)).toEqual(["A"]);
  });
});

describe("assabet adapter (Red Hook Public Library)", () => {
  const fetcher = new FixtureFetcher((u) =>
    u.pathname === "/calendar/2026-december/"
      ? "assabet/redhook-2026-december.html"
      : { body: "<html></html>" },
  );
  const source = makeSource({
    adapter: "assabet",
    url: "https://redhooklibrary.assabetinteractive.com/calendar/",
    default_venue: redHook,
  });

  it("reads one month page per month in the window", async () => {
    const out = await assabetAdapter(makeContext(source, fetcher, { today: "2026-12-01" }));
    expect(fetcher.requested).toEqual([
      "https://redhooklibrary.assabetinteractive.com/calendar/2026-december/",
      "https://redhooklibrary.assabetinteractive.com/calendar/2027-january/",
    ]);
    const events = valid(out);
    expect(events).toHaveLength(68);
    const lego = events.find((e) => e.title === "Lego Club");
    expect(lego).toMatchObject({
      starts_at: "2026-12-01T21:00:00.000Z",
      ends_at: "2026-12-01T22:00:00.000Z",
      duration_minutes: 60,
      venue_name: expect.stringContaining("Red Hook Public Library"),
      address: "7444 S Broadway, Red Hook, NY, 12571",
      town: "Red Hook",
    });
    expect(lego?.description).toMatch(/LEGO Club every Tuesday/);
    expect(lego?.description).not.toMatch(/<a |Learn More/);
  });

  it("keeps only the window", async () => {
    const out = await assabetAdapter(makeContext(source, fetcher, { today: "2026-12-20" }));
    for (const e of valid(out)) expect(e.starts_at.slice(0, 10) >= "2026-12-20").toBe(true);
  });

  it("the generic jsonld adapter fills month placeholders", async () => {
    const f = new FixtureFetcher(() => "assabet/redhook-2026-december.html");
    const src = makeSource({ adapter: "jsonld", url: "https://example.org/cal/{yyyy}-{month}/" });
    await jsonLdAdapter(makeContext(src, f, { today: "2026-12-01" }));
    expect(f.requested).toEqual([
      "https://example.org/cal/2026-december/",
      "https://example.org/cal/2027-january/",
    ]);
  });
});

describe("libcal adapter (Grinnell Library)", () => {
  it("turns the calendar page address into its iCal feed", () => {
    expect(libcalIcalUrl("https://grinnell-library.libcal.com/calendar?cid=21750&t=d")).toBe(
      "https://grinnell-library.libcal.com/ical_subscribe.php?src=p&cid=21750",
    );
    expect(() => libcalIcalUrl("https://grinnell-library.libcal.com/calendar")).toThrow(/cid/);
  });

  it("reads the feed and puts room names in front of the library", async () => {
    const fetcher = new FixtureFetcher(() => "libcal/grinnell.ics");
    const source = makeSource({
      adapter: "libcal",
      url: "https://grinnell-library.libcal.com/calendar?cid=21750",
      default_venue: {
        name: "Grinnell Library",
        address: "2642 East Main Street, Wappingers Falls, NY 12590",
        town: "Wappingers Falls",
      },
    });
    const events = valid(await libcalAdapter(makeContext(source, fetcher)));
    expect(fetcher.requested[0]).toContain("ical_subscribe.php?src=p&cid=21750");
    expect(events.length).toBeGreaterThan(40);
    const story = events.find((e) => e.title === "Toddler & Pre-K Storytime");
    expect(story).toMatchObject({
      venue_name: "Community Room, Grinnell Library",
      address: "2642 East Main Street, Wappingers Falls, NY 12590",
      age_min_months: 18,
      age_max_months: 71,
    });
  });
});

describe("engaged-patrons adapter (Starr Library)", () => {
  it("needs the SiteID", () => {
    expect(engagedPatronsSiteId("https://engagedpatrons.org/EventsCalendar.cfm?SiteID=3635")).toBe(
      "3635",
    );
    expect(() => engagedPatronsSiteId("https://engagedpatrons.org/")).toThrow(/SiteID/);
  });

  it("reads the embedded upcoming list with its free text times", async () => {
    const fetcher = new FixtureFetcher(() => "engaged-patrons/starr-mini.html");
    const source = makeSource({
      adapter: "engaged-patrons",
      url: "https://engagedpatrons.org/EventsCalendar.cfm?SiteID=3635",
      default_venue: {
        name: "Starr Library",
        address: "68 W Market St, Rhinebeck, NY",
        town: "Rhinebeck",
      },
    });
    const events = valid(
      await engagedPatronsAdapter(makeContext(source, fetcher, { today: "2026-12-10" })),
    );
    expect(fetcher.requested[0]).toContain("miniEventsList.cfm?siteid=3635");
    expect(events).toHaveLength(20);
    // "Tuesday, Dec. 15, 10:15-11:15am"
    expect(events.find((e) => e.title === "Story Time with Robbie!")).toMatchObject({
      starts_at: "2026-12-15T15:15:00.000Z",
      ends_at: "2026-12-15T16:15:00.000Z",
      venue_name: "Starr Library",
      town: "Rhinebeck",
    });
    // "Thursday, Dec. 10, 5:30-7PM"
    expect(events.find((e) => e.title.startsWith("Rhinebeck Historical"))?.starts_at).toBe(
      "2026-12-10T22:30:00.000Z",
    );
  });
});

describe("librarymarket adapter (Poughkeepsie Public Library District)", () => {
  it("unions bracketed age groups", () => {
    expect(ageGroupRange(["Early Childhood (Birth - 2)", "Preschool (3-5)"])).toEqual({
      age_min_months: 0,
      age_max_months: 71,
      age_text: "Early Childhood (Birth - 2), Preschool (3-5)",
    });
    expect(ageGroupRange(["Preschool (3-5)", "Families"])).toBeNull();
  });

  it("reads the list view with rooms, branches and age groups", async () => {
    const fetcher = new FixtureFetcher(() => "librarymarket/poughkeepsie-list.html");
    const source = makeSource({
      adapter: "librarymarket",
      url: "https://poughkeepsie.librarycalendar.com/events/list?age_groups[1]=1",
      max_pages: 2,
    });
    const events = valid(
      await libraryMarketAdapter(makeContext(source, fetcher, { today: "2026-12-10" })),
    );
    expect(events).toHaveLength(24);
    expect(fetcher.requested.length).toBeLessThanOrEqual(2);
    expect(fetcher.requested[0]).toContain("age_groups");
    const music = events.find((e) => e.title === "Music & Movement");
    expect(music).toMatchObject({
      starts_at: "2026-12-10T15:00:00.000Z",
      ends_at: "2026-12-10T16:00:00.000Z",
      venue_name: "JLP Pre-Schooler Learning Center (Second Floor) at Adriance Memorial Library",
      age_min_months: 0,
      age_max_months: 71,
      source_url: "https://poughkeepsie.librarycalendar.com/event/music-movement-29944",
    });
    expect(music?.categories).toContain("Children's Program");
  });
});

describe("squarespace adapter (Locust Grove)", () => {
  it("reads the event list and takes exact times from the calendar links", async () => {
    const fetcher = new FixtureFetcher(() => "squarespace/locust-grove-upcomingevents.html");
    const source = makeSource({
      adapter: "squarespace",
      url: "https://www.lgny.org/upcomingevents",
    });
    const events = valid(
      await squarespaceAdapter(
        makeContext(source, fetcher, { today: "2026-12-10", toDate: "2027-03-31" }),
      ),
    );
    expect(events.length).toBeGreaterThan(3);
    expect(events.find((e) => e.source_event_key === "holiday-open-house-tour-4")).toMatchObject({
      title: "Holiday Open House Tour",
      starts_at: "2026-12-12T16:00:00.000Z",
      ends_at: "2026-12-12T20:00:00.000Z",
      venue_name: "Locust Grove Historic Site",
      address: "2683 South Road Poughkeepsie, NY, 12601",
      source_url: "https://www.lgny.org/upcomingevents/holiday-open-house-tour-4",
    });
  });
});

describe("nys-parks adapter", () => {
  it("reads times, cost and registration from an event page", () => {
    const d = parseParksDetail(fixture("nys-parks/knee-high-naturalists-2.html"));
    expect(d).toMatchObject({
      start: "20261210T100000",
      end: "20261210T110000",
      timeZone: "America/New_York",
      cost: "Free",
      registrationRequired: true,
      park: "Thacher State Park",
    });
    expect(d.description).toMatch(/ages 3-5/);
  });

  it("filters the region list to the family's parks and reads each kept event page", async () => {
    const fetcher = new FixtureFetcher((u) => {
      if (u.pathname === "/visit/events")
        return u.searchParams.get("page")
          ? { body: "<html></html>" }
          : "nys-parks/taconic-page0.html";
      return "nys-parks/knee-high-naturalists-2.html";
    });
    const source = makeSource({
      adapter: "nys-parks",
      url: "https://parks.ny.gov/visit/events",
      regions: ["Taconic"],
      parks: ["Clermont State Historic Site", "Olana State Historic Site"],
    });
    const events = valid(
      await nysParksAdapter(makeContext(source, fetcher, { today: "2026-12-10" })),
    );
    expect(fetcher.requested[0]).toBe(
      "https://parks.ny.gov/visit/events?region%5BTaconic%5D=Taconic",
    );
    expect(events.map((e) => e.title).sort()).toEqual(
      expect.arrayContaining(["The American Girls of Clermont"]),
    );
    expect(events.length).toBe(2);
    // Every detail page here is the Knee High fixture, so the times come from it.
    expect(events[0]).toMatchObject({ cost_type: "free", registration: "required" });
    expect(events[0]?.starts_at).toMatch(/T15:00:00.000Z$/);
  });
});

describe("nps adapter", () => {
  class HeaderFetcher implements Fetcher {
    readonly options: GetOptions[] = [];
    readonly urls: string[] = [];
    async get(url: string, options: GetOptions = {}) {
      this.urls.push(url);
      this.options.push(options);
      return { url, status: 200, body: fixture("nps/events.json"), fromCache: false };
    }
  }

  it("sends the key in a header, never the url, and makes one row per date and slot", async () => {
    const fetcher = new HeaderFetcher();
    const source = makeSource({
      adapter: "nps",
      url: "https://developer.nps.gov/api/v1/events",
      park_codes: ["thrb", "feha"],
    });
    const ctx = makeContext(source, fetcher, { today: "2026-12-10", toDate: "2026-12-12" });
    const events = valid(await npsAdapter({ ...ctx, secret: () => "test-key-123" }));
    expect(fetcher.urls[0]).not.toContain("test-key-123");
    expect(fetcher.options[0]?.headers).toEqual({ "X-Api-Key": "test-key-123" });
    expect(fetcher.urls[0]).toContain("parkCode=thrb%2Cfeha");
    const tours = events.filter((e) => e.title === "House Tour");
    // Four tours a day on Dec 10, 11 and 12.
    expect(tours).toHaveLength(12);
    expect(tours[0]).toMatchObject({
      starts_at: "2026-12-10T16:00:00.000Z",
      ends_at: "2026-12-10T16:45:00.000Z",
      cost_type: "free",
      registration: "required",
    });
    expect(events.every((e) => e.venue_name !== "Gateway National Recreation Area")).toBe(true);
  });

  it("explains how to add a missing key", async () => {
    const source = makeSource({
      adapter: "nps",
      url: "https://developer.nps.gov/api/v1/events",
      park_codes: ["hofr"],
    });
    const ctx = makeContext(source, new HeaderFetcher());
    await expect(npsAdapter({ ...ctx, secret: () => null })).rejects.toThrow(/api:nps/);
  });
});

describe("eventbrite adapter", () => {
  it("refuses to run without a token and says how to add one", async () => {
    const source = makeSource({
      adapter: "eventbrite",
      url: "https://www.eventbrite.com/",
      organizer_ids: ["123"],
    });
    const ctx = makeContext(source, new FixtureFetcher(() => null));
    await expect(eventbriteAdapter({ ...ctx, secret: () => null })).rejects.toThrow(
      /api:eventbrite/,
    );
  });

  it("reads an organizer's live events, following continuation", async () => {
    const options: GetOptions[] = [];
    const urls: string[] = [];
    const fetcher: Fetcher = {
      async get(url, opts = {}) {
        urls.push(url);
        options.push(opts);
        const page = new URL(url).searchParams.get("continuation") ? "page2" : "page1";
        return {
          url,
          status: 200,
          body: fixture(`eventbrite/organizer-events-${page}.sample.json`),
          fromCache: false,
        };
      },
    };
    const source = makeSource({
      adapter: "eventbrite",
      url: "https://www.eventbrite.com/",
      organizer_ids: ["12345678"],
    });
    const ctx = makeContext(source, fetcher);
    const events = valid(await eventbriteAdapter({ ...ctx, secret: () => "tok" }));
    expect(urls).toHaveLength(2);
    expect(urls.every((u) => !u.includes("tok"))).toBe(true);
    expect(options[0]?.headers).toEqual({ Authorization: "Bearer tok" });
    expect(events.map((e) => e.title)).toEqual([
      "Guided Hike at the Grove",
      "Paper Flowers Workshop",
    ]);
    expect(events[0]).toMatchObject({
      starts_at: "2026-12-19T15:00:00.000Z",
      cost_type: "free",
      venue_name: "Locust Grove Historic Site",
      town: "Poughkeepsie",
    });
  });
});
