import { describe, expect, it } from "vitest";
import { detectSources, suggestionYaml } from "../src/sources/detect.ts";
import { FixtureFetcher } from "./helpers.ts";

describe("detectSources", () => {
  it("names the platform behind a library home page", async () => {
    const home = `<html><body>
      <a href="https://kingstonlibrary.assabetinteractive.com/calendar/holiday-book-fairies/">x</a>
      <a href="https://engagedpatrons.org/EventsCalendar.cfm?SiteID=6141">Calendar</a>
      <iframe src="https://grinnell-library.libcal.com/widget/events/minicalendar?&cal_id=21750&l=3"></iframe>
      <iframe src="https://calendar.google.com/calendar/embed?src=family%40example.org&ctz=America/New_York"></iframe>
      <a href="webcal://example.org/events.ics">Subscribe</a>
    </body></html>`;
    const fetcher = new FixtureFetcher((u) => (u.pathname === "/" ? { body: home } : null));
    const found = await detectSources(fetcher, "https://library.example/");
    expect(found.map((s) => `${s.adapter} ${s.url}`)).toEqual([
      "libcal https://grinnell-library.libcal.com/calendar?cid=21750",
      "assabet https://kingstonlibrary.assabetinteractive.com/calendar/",
      "engaged-patrons https://engagedpatrons.org/EventsCalendar.cfm?SiteID=6141",
      "ics https://calendar.google.com/calendar/ical/family%40example.org/public/basic.ics",
      "ics https://example.org/events.ics",
    ]);
  });

  it("checks The Events Calendar API on WordPress sites and counts JSON-LD events", async () => {
    const home = `<html><head><link href="/wp-content/x.css"></head><body>
      <script type="application/ld+json">{"@type":"Event","name":"Walk","startDate":"2026-12-12"}</script></body></html>`;
    const fetcher = new FixtureFetcher((u) => {
      if (u.pathname === "/") return { body: home };
      if (u.pathname === "/wp-json/tribe/events/v1/events") return { body: '{"events":[]}' };
      return null;
    });
    const found = await detectSources(fetcher, "https://walkway.example/");
    expect(found.map((s) => s.adapter)).toEqual(["tec-rest", "jsonld"]);
    expect(suggestionYaml(found[0] as never, "walkway", "Walkway")).toContain(
      "url: https://walkway.example/wp-json/tribe/events/v1/events",
    );
  });

  it("offers My Calendar feeds with month_params", async () => {
    const home = `<link href="/wp-content/plugins/my-calendar/css/x.css">`;
    const fetcher = new FixtureFetcher((u) => (u.pathname === "/" ? { body: home } : null));
    const [first] = await detectSources(fetcher, "https://staatsburglibrary.example/");
    expect(first).toMatchObject({
      adapter: "ics",
      url: "https://staatsburglibrary.example/feed/my-calendar-ics/",
      options: { month_params: true },
    });
    expect(suggestionYaml(first as never, "s", "S")).toContain("month_params: true");
  });
});
