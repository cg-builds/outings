import { describe, expect, it } from "vitest";
import { icsAdapter } from "../../src/adapters/ics.ts";
import { type EventInput, eventInputSchema } from "../../src/events/model.ts";
import { FixtureFetcher, makeContext, makeSource } from "../helpers.ts";

const librarySource = makeSource({
  adapter: "ics",
  url: "https://hydeparklibrary.org/feed/my-calendar-ics/",
  month_params: true,
  default_venue: { name: "Hyde Park Free Library", address: "2 Main Street", town: "Hyde Park" },
});

function libraryFetcher() {
  return new FixtureFetcher((url) => {
    const key = `${url.searchParams.get("yr")}-${url.searchParams.get("month")}`;
    if (key === "2026-12") return "hyde-park-library/2026-12.ics";
    if (key === "2027-1") return "hyde-park-library/2027-01.ics";
    return null;
  });
}

async function runLibrary(): Promise<EventInput[]> {
  const out = await icsAdapter(makeContext(librarySource, libraryFetcher()));
  return out.events.map((e) => eventInputSchema.parse(e));
}

describe("ics adapter on the saved Hyde Park Free Library feeds", () => {
  it("fetches one feed per month with My Calendar month parameters", async () => {
    const fetcher = libraryFetcher();
    await icsAdapter(makeContext(librarySource, fetcher));
    expect(fetcher.requested).toEqual([
      "https://hydeparklibrary.org/feed/my-calendar-ics/?yr=2026&month=12",
      "https://hydeparklibrary.org/feed/my-calendar-ics/?yr=2027&month=1",
    ]);
  });

  it("keeps every event inside the window with its categories stored, every one valid", async () => {
    const events = await runLibrary();
    for (const e of events) {
      expect(e.starts_at.slice(0, 10) >= "2026-12-09").toBe(true);
      expect(e.starts_at.slice(0, 10) <= "2027-01-31").toBe(true);
      expect(e.categories.length).toBeGreaterThan(0);
    }
    const categories = new Set(events.flatMap((e) => e.categories));
    expect(categories).toContain("Children");
    expect(categories).toContain("Adult");
  });

  it("keeps only wanted categories when a filter is set", async () => {
    const childrenOnly = makeSource({ ...librarySource, categories: ["children"] });
    const out = await icsAdapter(makeContext(childrenOnly, libraryFetcher()));
    const events = out.events.map((e) => eventInputSchema.parse(e));
    const all = await runLibrary();
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThan(all.length);
    for (const e of events) expect(e.categories).toContain("Children");
  });

  it("keeps the DTSTART occurrence when a feed's RRULE ends before it starts", async () => {
    // The January feed lists Mother Goose Storytime on Jan 4 with UNTIL=20261214.
    const motherGoose = (await runLibrary()).filter((e) => e.title === "Mother Goose Storytime");
    expect(motherGoose.map((e) => e.starts_at)).toEqual(["2027-01-04T14:30:00.000Z"]);
    expect(motherGoose[0]).toMatchObject({
      age_text: "babies through 36 months",
      age_min_months: 0,
      age_max_months: 36,
    });
    expect(motherGoose[0]?.description).toContain("babies through 36 months");
  });

  it("expands the weekly Pre-K Storytime RRULE into occurrences at the right local time", async () => {
    const storytimes = (await runLibrary()).filter((e) => e.title === "Pre-K Storytime");
    expect(storytimes.map((e) => e.starts_at)).toEqual([
      "2026-12-15T15:30:00.000Z",
      "2026-12-22T15:30:00.000Z",
      "2026-12-29T15:30:00.000Z",
      "2027-01-05T15:30:00.000Z",
      "2027-01-12T15:30:00.000Z",
      "2027-01-19T15:30:00.000Z",
    ]);
    const first = storytimes[0] as EventInput;
    expect(first.ends_at).toBe("2026-12-15T16:30:00.000Z");
    expect(first.duration_minutes).toBe(60);
    expect(first.series_key).toBe("event-369");
    expect(first.recurrence_rule).toContain("FREQ=WEEKLY");
    expect(first.timezone).toBe("America/New_York");
    expect(first.age_text).toBe("ages 3 and up");
    expect(first.description).toContain("Storytime for preschoolers");
    // The feed gives no location for storytime, so the configured default venue fills in.
    expect(first.venue_name).toBe("Hyde Park Free Library");
    expect(first.town).toBe("Hyde Park");
    // Nothing the feed doesn't say is filled in.
    expect(first.cost_type).toBeNull();
    expect(first.cost_text).toBeNull();
    expect(first.registration).toBeNull();
  });

  it("uses the feed's own LOCATION when it has one", async () => {
    const craft = (await runLibrary()).find((e) => e.title === "Gingerbread House Craft");
    expect(craft?.venue_name).toBe("Hyde Park Library");
    expect(craft?.address).toBe("2 Main St Hyde Park New York 12538");
  });

  it("gives every occurrence a unique, stable key", async () => {
    const a = (await runLibrary()).map((e) => e.source_event_key);
    const b = (await runLibrary()).map((e) => e.source_event_key);
    expect(new Set(a).size).toBe(a.length);
    expect(b).toEqual(a);
  });
});

const SYNTHETIC = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:test
BEGIN:VTIMEZONE
TZID:America/New_York
BEGIN:STANDARD
DTSTART:20251102T020000
TZOFFSETFROM:-0400
TZOFFSETTO:-0500
RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:20260308T020000
TZOFFSETFROM:-0500
TZOFFSETTO:-0400
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
UID:weekly-1
SUMMARY:Baby Lapsit
CATEGORIES:Kids
DTSTART;TZID=America/New_York:20261202T100000
DTEND;TZID=America/New_York:20261202T103000
RRULE:FREQ=WEEKLY;COUNT=6
EXDATE;TZID=America/New_York:20261223T100000
END:VEVENT
BEGIN:VEVENT
UID:weekly-1
RECURRENCE-ID;TZID=America/New_York:20261216T100000
SUMMARY:Baby Lapsit (moved to 11)
CATEGORIES:Kids
DTSTART;TZID=America/New_York:20261216T110000
DTEND;TZID=America/New_York:20261216T113000
END:VEVENT
BEGIN:VEVENT
UID:fair-1
SUMMARY:Winter Fair
CATEGORIES:Kids
DTSTART;VALUE=DATE:20261219
DTEND;VALUE=DATE:20261221
STATUS:CANCELLED
END:VEVENT
END:VCALENDAR`;

describe("ics adapter on repeats with exceptions", () => {
  it("applies EXDATE and RECURRENCE-ID overrides, and reads all day and cancelled events", async () => {
    const source = makeSource({ adapter: "ics", url: "https://example.org/cal.ics" });
    const fetcher = new FixtureFetcher(() => ({ body: SYNTHETIC }));
    const out = await icsAdapter(makeContext(source, fetcher, { today: "2026-12-09" }));
    const events = out.events.map((e) => eventInputSchema.parse(e));

    const lapsits = events.filter((e) => e.series_key === "weekly-1");
    expect(lapsits.map((e) => [e.title, e.starts_at])).toEqual([
      ["Baby Lapsit", "2026-12-09T15:00:00.000Z"],
      ["Baby Lapsit (moved to 11)", "2026-12-16T16:00:00.000Z"],
      // Dec 23 is an EXDATE.
      ["Baby Lapsit", "2026-12-30T15:00:00.000Z"],
      ["Baby Lapsit", "2027-01-06T15:00:00.000Z"],
    ]);

    const fair = events.find((e) => e.title === "Winter Fair");
    expect(fair).toMatchObject({
      starts_at: "2026-12-19",
      ends_at: "2026-12-20",
      all_day: true,
      status: "cancelled",
      timezone: null,
    });
  });
});
