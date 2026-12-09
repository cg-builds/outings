import { describe, expect, it } from "vitest";
import { tecRestAdapter } from "../../src/adapters/tec-rest.ts";
import { eventInputSchema } from "../../src/events/model.ts";
import { FixtureFetcher, fixture, makeContext, makeSource } from "../helpers.ts";

const museum = makeSource({
  adapter: "tec-rest",
  url: "https://mhdm.org/wp-json/tribe/events/v1/events",
  default_venue: {
    name: "Mid-Hudson Discovery Museum",
    address: "75 North Water Street, Poughkeepsie, NY 12601",
    town: "Poughkeepsie",
  },
});

const page1 = JSON.parse(fixture("mhdm/events-page1.json")) as { events: unknown[] };
const page2 = JSON.parse(fixture("mhdm/events-page2.json")) as { events: unknown[] };

function museumFetcher() {
  return new FixtureFetcher((url) =>
    url.searchParams.get("page") === "2" ? "mhdm/events-page2.json" : "mhdm/events-page1.json",
  );
}

describe("tec-rest adapter on the saved Mid-Hudson Discovery Museum pages", () => {
  it("asks for the window and follows next_rest_url through every page", async () => {
    const fetcher = museumFetcher();
    const out = await tecRestAdapter(makeContext(museum, fetcher));
    expect(fetcher.requested).toHaveLength(2);
    const first = new URL(fetcher.requested[0] as string);
    expect(first.searchParams.get("start_date")).toBe("2026-12-09 00:00:00");
    expect(first.searchParams.get("end_date")).toBe("2027-01-31 23:59:59");
    expect(out.events).toHaveLength(page1.events.length + page2.events.length);
    expect(out.httpStatus).toBe(200);
  });

  it("maps fields without inventing any", async () => {
    const out = await tecRestAdapter(makeContext(museum, museumFetcher()));
    const events = out.events.map((e) => eventInputSchema.parse(e));
    const dance = events.find((e) => e.source_event_key === "10003900");
    expect(dance).toMatchObject({
      title: "Wellness Wednesday: Toddler & Me – Dance and Movement",
      starts_at: "2026-12-09T15:30:00.000Z",
      ends_at: "2026-12-09T16:30:00.000Z",
      all_day: false,
      timezone: "America/New_York",
      duration_minutes: 60,
      // The API's venue is empty, so the configured default venue is used.
      venue_name: "Mid-Hudson Discovery Museum",
      town: "Poughkeepsie",
      // The API's cost is empty: stays null.
      cost_text: null,
      cost_type: null,
      age_text: "children ages 1-3",
      image_url: "https://mhdm.org/wp-content/uploads/2025/08/Dance-and-Movement.jpg",
      source_url:
        "https://mhdm.org/event/wellness-wednesday-toddler-me-dance-and-movement-2-2-2/2026-12-09/",
      extraction_method: "feed",
    });
    expect(dance?.categories).toContain("Featured Event - Things To Do");
    expect(dance?.description).toContain("Cherilyn’s School of Dance");
  });

  it("keeps only wanted categories when a filter is set", async () => {
    const filtered = makeSource({ ...museum, categories: ["no such category"] });
    const out = await tecRestAdapter(makeContext(filtered, museumFetcher()));
    expect(out.events).toHaveLength(0);
  });
});
