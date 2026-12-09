import { describe, expect, it } from "vitest";
import { dutchessAdapter, parseDetailPage } from "../../src/adapters/dutchess.ts";
import { eventInputSchema } from "../../src/events/model.ts";
import { FixtureFetcher, fixture, makeContext, makeSource } from "../helpers.ts";

const source = makeSource({
  adapter: "dutchess",
  url: "https://destinationdutchess.com/calendar",
  category_id: 13,
});

function dutchessFetcher() {
  return new FixtureFetcher((url) => {
    if (url.pathname === "/show-events") {
      const month = `${url.searchParams.get("y")}-${url.searchParams.get("m")}`;
      const page = url.searchParams.get("page");
      if (month === "2026-12" && page === "1") return "dutchess/show-events-2026-12-p1.json";
      if (month === "2026-12" && page === "2") return "dutchess/show-events-2026-12-p2.json";
      return "dutchess/show-events-empty.json";
    }
    if (url.pathname === "/event-view/45515_2026_12_09") {
      return "dutchess/event-view-45515_2026_12_09.html";
    }
    return null;
  });
}

describe("dutchess adapter on saved calendar responses", () => {
  it("reads the list pages, both the array and the keyed object shapes", async () => {
    const fetcher = dutchessFetcher();
    const out = await dutchessAdapter(makeContext(source, fetcher));
    const p1 = JSON.parse(fixture("dutchess/show-events-2026-12-p1.json")).data as unknown[];
    const p2 = Object.values(JSON.parse(fixture("dutchess/show-events-2026-12-p2.json")).data);
    expect(out.events).toHaveLength(p1.length + p2.length);
    const listCall = new URL(fetcher.requested[0] as string);
    expect(listCall.searchParams.get("type")).toBe("13");
  });

  it("fetches one detail page per event, not per date, and survives failed ones", async () => {
    const fetcher = dutchessFetcher();
    const out = await dutchessAdapter(makeContext(source, fetcher));
    const detailCalls = fetcher.requested.filter((u) => u.includes("/event-view/"));
    const ids = detailCalls.map((u) => u.split("/event-view/")[1]?.split("_")[0]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(out.notes.some((n) => n.includes("detail page"))).toBe(true);
  });

  it("combines list and detail fields, leaving unknowns null", async () => {
    const out = await dutchessAdapter(makeContext(source, dutchessFetcher()));
    const events = out.events.map((e) => eventInputSchema.parse(e));
    const dance = events.find((e) => e.source_event_key === "45515_2026_12_09");
    expect(dance).toMatchObject({
      series_key: "45515",
      starts_at: "2026-12-09T15:30:00.000Z",
      ends_at: "2026-12-09T16:30:00.000Z",
      all_day: null,
      venue_name: "Mid-Hudson Discovery Museum",
      address: "75 North Water Street, Poughkeepsie, NY 12601",
      town: "Poughkeepsie",
      cost_text: "Included with museum admission!",
      cost_type: "with_admission",
      source_url: "https://destinationdutchess.com/event-view/45515_2026_12_09",
      extraction_method: "html",
    });

    // An event whose detail page failed keeps the list's town and nothing more.
    const other = events.find((e) => e.source_event_key === "46008_2026_12_11");
    expect(other).toMatchObject({ town: "Poughkeepsie", venue_name: null, cost_text: null });
  });
});

describe("parseDetailPage", () => {
  it("reads cost and a three line address", () => {
    expect(parseDetailPage(fixture("dutchess/event-view-45515_2026_12_09.html"))).toEqual({
      costText: "Included with museum admission!",
      venueName: "Mid-Hudson Discovery Museum",
      address: "75 North Water Street, Poughkeepsie, NY 12601",
      town: "Poughkeepsie",
    });
  });

  it("returns nulls when the items are missing", () => {
    expect(parseDetailPage("<html><body><h1>x</h1></body></html>")).toEqual({
      costText: null,
      venueName: null,
      address: null,
      town: null,
    });
  });
});
