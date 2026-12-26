import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  escapeText,
  foldLine,
  googleCalendarUrl,
  icsFileName,
  locationText,
  toIcs,
} from "../src/calendar/ics.ts";
import { settingsSchema } from "../src/config/schema.ts";
import { syncSourcesTable, upsertEvents } from "../src/db/events.ts";
import { type Db, openDb } from "../src/db/index.ts";
import { calendarsPanel, maskEmails } from "../src/demo/build.ts";
import { blankEvent, type EventInput } from "../src/events/model.ts";
import { needsBooking } from "../src/scoring/score.ts";
import { type ApiContext, listEvents, rightNow } from "../src/web/api.ts";
import { allowedHost, handle } from "../src/web/server.ts";
import { makeSource } from "./helpers.ts";

const base = {
  id: 7,
  title: "Toddler Storytime, with songs; bring a blanket",
  description: "Line one\nLine two",
  starts_at: "2026-12-12T15:30:00.000Z",
  ends_at: "2026-12-12T16:15:00.000Z",
  venue_name: "Hyde Park Free Library",
  address: "2 Main Street, Hyde Park, NY 12538",
  town: "Hyde Park",
  source_url: "https://example.org/e/7",
};

describe("calendar export", () => {
  it("escapes and folds per RFC 5545", () => {
    expect(escapeText("a,b;c\\d\ne")).toBe("a\\,b\\;c\\\\d\\ne");
    const long = `SUMMARY:${"x".repeat(100)}`;
    const folded = foldLine(long);
    expect(folded.split("\r\n ").every((l) => Buffer.byteLength(l) <= 75)).toBe(true);
    expect(folded.replace(/\r\n /g, "")).toBe(long);
  });

  it("writes a timed event in UTC", () => {
    const ics = toIcs([base], new Date("2026-12-09T12:00:00Z"));
    expect(ics).toContain("BEGIN:VCALENDAR\r\n");
    expect(ics).toContain("DTSTART:20261212T153000Z");
    expect(ics).toContain("DTEND:20261212T161500Z");
    expect(ics).toContain("SUMMARY:Toddler Storytime\\, with songs\\; bring a blanket");
    expect(ics).toContain("UID:outings-event-7@outings.local");
    expect(ics).toContain(
      "LOCATION:Hyde Park Free Library\\, 2 Main Street\\, Hyde Park\\, NY 12538",
    );
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
  });

  it("says so when it had to guess an end time", () => {
    const ics = toIcs([{ ...base, ends_at: null }]);
    expect(ics).toContain("DTEND:20261212T163000Z");
    expect(ics.replace(/\r\n /g, "")).toContain("End time not listed by the source");
  });

  it("makes date only events all day", () => {
    const ics = toIcs([{ ...base, starts_at: "2026-12-24", ends_at: null }]);
    expect(ics).toContain("DTSTART;VALUE=DATE:20261224");
    expect(ics).toContain("DTEND;VALUE=DATE:20261225");
  });

  it("builds a Google Calendar template link", () => {
    const url = new URL(googleCalendarUrl(base));
    expect(url.origin + url.pathname).toBe("https://calendar.google.com/calendar/render");
    expect(url.searchParams.get("action")).toBe("TEMPLATE");
    expect(url.searchParams.get("dates")).toBe("20261212T153000Z/20261212T161500Z");
    expect(url.searchParams.get("text")).toBe(base.title);
    expect(url.searchParams.get("location")).toContain("2 Main Street");
  });

  it("skips location parts already said", () => {
    expect(
      locationText({
        ...base,
        venue_name: "Library, 2 Main Street, Hyde Park",
        address: "2 Main Street",
      }),
    ).toBe("Library, 2 Main Street, Hyde Park");
    expect(icsFileName("Santa's Farm Visit!")).toBe("outings-santa-s-farm-visit.ics");
  });
});

describe("booking words", () => {
  it.each([
    [{ registration: null, cost_text: "Free! Registration required.", description: null }, true],
    [{ registration: null, cost_text: null, description: "we encourage you to preregister" }, true],
    [{ registration: null, cost_text: "$29 tickets", description: null }, true],
    [{ registration: "required", cost_text: null, description: null }, true],
    [{ registration: null, cost_text: "Free", description: "Drop in any time." }, false],
    [
      { registration: null, cost_text: null, description: "Anyone welcome; no sign-up is required!" },
      false,
    ],
    [{ registration: null, cost_text: null, description: "No registration is required." }, false],
    [{ registration: null, cost_text: null, description: "Registration is not required." }, false],
    [{ registration: null, cost_text: "No tickets needed", description: null }, false],
    [
      { registration: null, cost_text: null, description: "No fee. Registration is required." },
      true,
    ],
  ])("%o -> %s", (event, expected) => {
    expect(needsBooking(event)).toBe(expected);
  });
});

describe("web app", () => {
  let db: Db;
  let ctx: ApiContext;
  let server: Server;
  let origin: string;
  let port: number;

  function ev(key: string, over: Partial<EventInput>): EventInput {
    return {
      ...blankEvent({
        source_event_key: key,
        title: key,
        starts_at: "2026-12-12T15:00:00.000Z",
        extraction_method: "feed",
      }),
      lat: 41.79,
      lng: -73.93,
      ...over,
    };
  }

  beforeEach(async () => {
    db = openDb(":memory:");
    syncSourcesTable(db, [makeSource({ id: "lib", adapter: "ics" })], "2026-12-01T00:00:00Z");
    upsertEvents(
      db,
      "lib",
      [
        ev("Toddler Storytime", {
          age_min_months: 24,
          age_max_months: 47,
          age_text: "ages 2-3",
          cost_type: "free",
        }),
        ev("Teen Gaming", { age_min_months: 156, age_max_months: 227, age_text: "teens" }),
        ev("Soon Puppet Show", { starts_at: "2026-12-09T17:00:00.000Z", cost_type: "free" }),
      ],
      "2026-12-01T00:00:00Z",
    );
    ctx = {
      db,
      settings: settingsSchema.parse({
        home: { label: "Home", lat: 41.7847, lng: -73.9332 },
        kids: [{ name: "Test", birthdate: "2023-06-15" }],
      }),
      home: { lat: 41.7847, lng: -73.9332 },
      now: () => new Date("2026-12-09T15:00:00Z"),
    };
    server = createServer((req, res) => {
      handle(ctx, req, res, port).catch((err: unknown) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    // The server listens on 127.0.0.1; "localhost" may try ::1 first and time out under load.
    origin = `http://127.0.0.1:${port}`;
  });

  afterEach(() => {
    server.close();
  });

  it("lists recommended events and hides the wrong age", () => {
    const titles = listEvents(ctx, { kid: null, days: 14, all: false }).map((c) => c.title);
    expect(titles).toContain("Toddler Storytime");
    expect(titles).not.toContain("Teen Gaming");
    expect(listEvents(ctx, { kid: null, days: 14, all: true }).map((c) => c.title)).toContain(
      "Teen Gaming",
    );
  });

  it("names the other calendars that list the same event", () => {
    syncSourcesTable(
      db,
      [
        makeSource({ id: "lib", adapter: "ics" }),
        makeSource({ id: "county", adapter: "dutchess" }),
      ],
      "2026-12-01T00:00:00Z",
    );
    upsertEvents(
      db,
      "county",
      [ev("Toddler Storytime", { age_text: "ages 2-3" })],
      "2026-12-01T00:00:00Z",
    );
    const ids = db
      .prepare("SELECT id, source_id FROM events WHERE title = 'Toddler Storytime' ORDER BY id")
      .all() as {
      id: number;
      source_id: string;
    }[];
    const kept = ids.find((r) => r.source_id === "lib")?.id;
    db.prepare("UPDATE events SET dedup_group_id = ? WHERE title = 'Toddler Storytime'").run(kept);
    const card = listEvents(ctx, { kid: null, days: 14, all: true }).find((c) => c.id === kept);
    const countyName = (
      db.prepare("SELECT name FROM sources WHERE id = 'county'").get() as { name: string }
    ).name;
    expect(card?.alsoOn).toEqual([countyName]);
    const other = listEvents(ctx, { kid: null, days: 14, all: true }).find(
      (c) => c.title === "Teen Gaming",
    );
    expect(other?.alsoOn).toEqual([]);
  });

  it("finds what starts in the next three hours", () => {
    const now = rightNow(ctx, null);
    expect(now.events.map((c) => c.title)).toEqual(["Soon Puppet Show"]);
    expect(now.napNow).toBe(false);
  });

  it("serves the page, the API and a calendar file", async () => {
    const page = await fetch(`${origin}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    const list = (await (await fetch(`${origin}/api/events?days=14`)).json()) as {
      events: { id: number; title: string }[];
    };
    const story = list.events.find((e) => e.title === "Toddler Storytime");
    expect(story).toBeDefined();
    const card = (await (await fetch(`${origin}/api/events/${story?.id}`)).json()) as {
      googleCalendarUrl: string;
      icsUrl: string;
    };
    expect(card.googleCalendarUrl).toContain("calendar.google.com");
    const ics = await fetch(`${origin}${card.icsUrl}`);
    expect(ics.headers.get("content-type")).toContain("text/calendar");
    expect(ics.headers.get("content-disposition")).toContain("outings-toddler-storytime.ics");
    expect(await ics.text()).toContain("SUMMARY:Toddler Storytime");
  });

  it("serves the weekend plan without weather when it can't fetch", async () => {
    const week = (await (await fetch(`${origin}/api/week`)).json()) as {
      today: string;
      days: {
        date: string;
        weather: unknown;
        stops: { card: { title: string }; leaveBy: string | null }[];
      }[];
      radar: unknown[];
    };
    expect(week.today).toBe("2026-12-09");
    expect(week.days.map((d) => d.date)).toEqual(["2026-12-12", "2026-12-13"]);
    expect(week.days[0]?.weather).toBeNull();
    const titles = week.days.flatMap((d) => d.stops.map((s) => s.card.title));
    expect(titles).toContain("Toddler Storytime");
    expect(titles).not.toContain("Teen Gaming");
  });

  it("exports many events in one calendar file", async () => {
    const picks = await fetch(`${origin}/api/calendar.ics?days=14`);
    expect(picks.headers.get("content-disposition")).toContain("outings-picks.ics");
    const body = await picks.text();
    expect(body).toContain("SUMMARY:Toddler Storytime");
    expect(body).not.toContain("Teen Gaming");
    const going = await (await fetch(`${origin}/api/calendar.ics?going=1`)).text();
    expect(going).not.toContain("BEGIN:VEVENT");
    const id = listEvents(ctx, { kid: null, days: 14, all: false })[0]?.id;
    await fetch(`${origin}/api/events/${id}/going`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ going: true }),
    });
    const after = await (await fetch(`${origin}/api/calendar.ics?going=1`)).text();
    expect(after.match(/BEGIN:VEVENT/g)?.length).toBe(1);
  });

  it("saves a journal entry from JSON only, and serves the family page", async () => {
    const id = listEvents(ctx, { kid: null, days: 14, all: false })[0]?.id;
    const form = await fetch(`${origin}/api/events/${id}/journal`, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ rating: 5 }),
    });
    expect(form.status).toBe(415);
    const bad = await fetch(`${origin}/api/events/${id}/journal`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rating: 9 }),
    });
    expect(bad.status).toBe(400);
    const ok = await fetch(`${origin}/api/events/${id}/journal`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rating: 5, note: "great" }),
    });
    expect(ok.status).toBe(200);
    const entry = (await ok.json()) as { id: number };
    const family = (await (await fetch(`${origin}/api/family`)).json()) as {
      journal: { rating: number }[];
      places: unknown[];
    };
    expect(family.journal[0]?.rating).toBe(5);
    expect(family.places).toEqual([]);
    // No photo folder in this test context, and the wrong type is refused first.
    const svg = await fetch(`${origin}/api/journal/${entry.id}/photo`, {
      method: "PUT",
      headers: { "Content-Type": "image/svg+xml" },
      body: "<svg/>",
    });
    expect(svg.status).toBe(415);
    const del = await fetch(`${origin}/api/journal/${entry.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect((await fetch(`${origin}/api/journal/${entry.id}`, { method: "DELETE" })).status).toBe(
      404,
    );
  });

  it("saves setup answers to settings.yaml and uses them at once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outings-web-setup-"));
    try {
      ctx.configDir = dir;
      writeFileSync(
        join(dir, "settings.yaml"),
        ["home:", "  label: Home", "  lat: 41.7847", "  lng: -73.9332", ""].join("\n"),
      );
      const view = (await (await fetch(`${origin}/api/setup`)).json()) as { home: string };
      expect(view.home).toBe("Home");
      const answers = {
        home: "Home",
        kids: [{ name: "Robin", birthdate: "2023-01-01", nap: null }],
        maxMinutes: 30,
        meals: [],
        digest: { enabled: false, address: null },
      };
      const bad = await fetch(`${origin}/api/setup`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...answers, maxMinutes: 0 }),
      });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { problems: { path: string }[] }).problems[0]?.path).toBe(
        "maxMinutes",
      );
      const ok = await fetch(`${origin}/api/setup`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(answers),
      });
      expect(ok.status).toBe(200);
      const meta = (await (await fetch(`${origin}/api/meta`)).json()) as {
        kids: { name: string }[];
        maxDriveMinutes: number;
      };
      expect(meta.kids.map((k) => k.name)).toEqual(["Robin"]);
      expect(meta.maxDriveMinutes).toBe(30);
      expect(readFileSync(join(dir, "settings.yaml"), "utf8")).toContain("Robin");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks going only from a JSON request", async () => {
    const list = listEvents(ctx, { kid: null, days: 14, all: false });
    const id = list[0]?.id;
    const form = await fetch(`${origin}/api/events/${id}/going`, {
      method: "PUT",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "going=true",
    });
    expect(form.status).toBe(415);
    const bad = await fetch(`${origin}/api/events/${id}/going`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ going: "yes" }),
    });
    expect(bad.status).toBe(400);
    const ok = await fetch(`${origin}/api/events/${id}/going`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ going: true }),
    });
    expect(ok.status).toBe(200);
    expect(
      listEvents(ctx, { kid: null, days: 14, all: false }).find((c) => c.id === id)?.going,
    ).toBe(true);
    const missing = await fetch(`${origin}/api/events/99999/going`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ going: true }),
    });
    expect(missing.status).toBe(404);
  });

  it("refuses other hosts and unknown paths", async () => {
    expect(allowedHost("localhost:4517", 4517)).toBe(true);
    expect(allowedHost("127.0.0.1:4517", 4517)).toBe(true);
    expect(allowedHost("evil.example:4517", 4517)).toBe(false);
    expect(allowedHost(undefined, 4517)).toBe(false);
    expect((await fetch(`${origin}/../package.json`)).status).toBe(404);
    expect((await fetch(`${origin}/api/nope`)).status).toBe(404);
  });
});

describe("demo safety", () => {
  it("masks contact emails but keeps image names", () => {
    expect(maskEmails("Questions? Write jane.doe@aol.com or info@library.org.")).toBe(
      "Questions? Write (email in the source listing) or (email in the source listing).",
    );
    expect(maskEmails("photo-@noon-cropped.jpg")).toBe("photo-@noon-cropped.jpg");
  });

  it("lists each calendar with its kind and health, and no addresses", () => {
    const db = openDb(":memory:");
    syncSourcesTable(
      db,
      [
        makeSource({ id: "lib", adapter: "assabet", name: "Town Library" }),
        makeSource({
          id: "mail",
          adapter: "newsletter",
          name: "Newsletters",
          url: "imaps://imap.example.org:993/Outings",
          user: "family@example.org",
          enabled: false,
        }),
      ],
      "2026-12-01T00:00:00Z",
    );
    const html = calendarsPanel(db, "2026-12-09", 0);
    expect(html).toContain("1 calendars on, 1 off");
    expect(html).toContain(
      "Town Library</b> <i>(Assabet Interactive library calendar)</i> not run yet",
    );
    expect(html).toContain("Newsletters</b>");
    expect(html).toContain("Waits for a mail account to read.");
    expect(html).not.toMatch(/https?:\/\//);
  });
});
