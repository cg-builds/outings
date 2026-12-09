import { readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { settingsSchema } from "../src/config/schema.ts";
import { composeDigest, escapeHtml } from "../src/digest/compose.ts";
import { isDigestDue, sendDigest } from "../src/digest/send.ts";
import {
  buildMessage,
  checkAddress,
  encodeHeader,
  SmtpClient,
  SmtpError,
} from "../src/mail/smtp.ts";
import { registrationRadar } from "../src/planner/radar.ts";
import { clock, planDay, settingOf, weekendDates } from "../src/planner/weekend.ts";
import type { EventRow, RankedEvent } from "../src/scoring/rank.ts";
import { fetchOutlook, isWet, readForecast } from "../src/weather/nws.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/nws/${name}`, import.meta.url), "utf8");

let nextId = 1;
function ranked(over: Partial<EventRow> = {}, extra: Partial<RankedEvent> = {}): RankedEvent {
  const event: EventRow = {
    id: nextId++,
    source_id: "s",
    source_name: "Source",
    title: "Story Time",
    description: null,
    source_url: "https://example.org/e",
    starts_at: "2026-12-12T15:00:00.000Z",
    ends_at: "2026-12-12T16:00:00.000Z",
    status: "scheduled",
    venue_name: "Library",
    address: null,
    town: null,
    lat: 41.78,
    lng: -73.93,
    cost_type: null,
    cost_amount_cents: null,
    cost_text: null,
    age_min_months: null,
    age_max_months: null,
    age_text: null,
    series_key: null,
    registration: null,
    registration_opens_at: null,
    registration_url: null,
    image_url: null,
    first_seen: "2026-12-01T00:00:00Z",
    all_day: 0,
    indoor_outdoor: null,
    going: 0,
    ...over,
  };
  return {
    event,
    date: event.starts_at.slice(0, 10),
    driveMinutes: 10,
    ageFit: "match",
    napConflict: false,
    score: 80,
    required: 45,
    recommended: true,
    worthTheDrive: false,
    regular: false,
    reasons: [],
    ...extra,
  };
}

const settings = settingsSchema.parse({});
const opts = {
  home: { lat: 41.78, lng: -73.93 },
  timeZone: "America/New_York",
  drive: settings.drive,
  meals: [],
};

describe("NWS forecast", () => {
  it("reads daytime periods from a saved real forecast", () => {
    const days = readForecast(fixture("forecast.json"));
    expect(days.length).toBeGreaterThanOrEqual(6);
    expect(days[0]).toMatchObject({ date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(new Set(days.map((d) => d.date)).size).toBe(days.length);
  });

  it("calls points then the forecast URL, as a public API", async () => {
    const calls: { url: string; publicApi?: boolean }[] = [];
    const fetcher = {
      async get(url: string, o?: { publicApi?: boolean }) {
        calls.push({ url, publicApi: o?.publicApi });
        const body = url.includes("/points/") ? fixture("points.json") : fixture("forecast.json");
        return { url, status: 200, body, fromCache: false };
      },
    };
    const days = await fetchOutlook(fetcher, 41.7848, -73.9332);
    expect(calls[0]?.url).toBe("https://api.weather.gov/points/41.7848,-73.9332");
    expect(calls[1]?.url).toContain("/gridpoints/");
    expect(calls.every((c) => c.publicApi)).toBe(true);
    expect(days.length).toBeGreaterThan(0);
  });

  it("calls a day wet from the chance or the words", () => {
    expect(isWet("Sunny", 0)).toBe(false);
    expect(isWet("Rain", 80)).toBe(true);
    expect(isWet("Chance Rain Showers", 40)).toBe(true);
    expect(isWet("Slight Chance Rain", null)).toBe(false);
    expect(isWet("Chance Rain Showers", 20)).toBe(false);
  });
});

describe("weekend planner", () => {
  it("finds the coming weekend", () => {
    expect(weekendDates("2026-12-09")).toEqual(["2026-12-12", "2026-12-13"]);
    expect(weekendDates("2026-12-12")).toEqual(["2026-12-12", "2026-12-13"]);
    expect(weekendDates("2026-12-13")).toEqual(["2026-12-13"]);
  });

  it("reads indoor or outdoor from the source, then the listing's own words, else unknown", () => {
    expect(settingOf({ indoor_outdoor: "indoor", title: "Hike", description: null })).toBe(
      "indoor",
    );
    expect(
      settingOf({ indoor_outdoor: null, title: "Winter hike on the trail", description: null }),
    ).toBe("outdoor");
    expect(settingOf({ indoor_outdoor: null, title: "Craft", description: null })).toBeNull();
  });

  it("picks two outings that fit with the drive between them, best first", () => {
    const morning = ranked(
      {
        title: "Morning",
        starts_at: "2026-12-12T15:00:00.000Z",
        ends_at: "2026-12-12T16:00:00.000Z",
      },
      { score: 70 },
    );
    const clash = ranked(
      {
        title: "Clash",
        starts_at: "2026-12-12T15:30:00.000Z",
        ends_at: "2026-12-12T16:30:00.000Z",
      },
      { score: 90 },
    );
    const afternoon = ranked(
      {
        title: "Afternoon",
        starts_at: "2026-12-12T19:00:00.000Z",
        ends_at: null,
        lat: 41.9,
        lng: -73.9,
      },
      { score: 60 },
    );
    const day = planDay("2026-12-12", [morning, clash, afternoon], null, opts);
    expect(day.stops.map((s) => s.ranked.event.title)).toEqual(["Clash", "Afternoon"]);
    expect(day.stops[0]?.leaveBy).toBe(10 * 60 + 30 - 10);
    expect(day.stops[1]?.driveFromPrevious).toBeGreaterThan(0);
    expect(day.stops[1]?.warnings).toContain("End time not given; planned as one hour");
  });

  it("never plans an event that isn't recommended", () => {
    const day = planDay("2026-12-12", [ranked({}, { recommended: false })], null, opts);
    expect(day.stops).toEqual([]);
  });

  it("flags nap and meal clashes", () => {
    const r = ranked(
      { starts_at: "2026-12-12T17:00:00.000Z", ends_at: "2026-12-12T18:00:00.000Z" },
      { napConflict: true },
    );
    const day = planDay("2026-12-12", [r], null, {
      ...opts,
      meals: [{ name: "lunch", start: "12:00", end: "13:00" }],
    });
    expect(day.stops[0]?.warnings.join(" ")).toMatch(/nap/);
    expect(day.stops[0]?.warnings.join(" ")).toMatch(/lunch/);
  });

  it("on a wet day prefers indoor picks, warns about the rest, and offers a rain plan", () => {
    const wet = {
      date: "2026-12-12",
      forecast: "Rain",
      precipChance: 90,
      high: 40,
      unit: "F",
      wet: true,
    };
    const outside = ranked(
      { title: "Farm hayride", starts_at: "2026-12-12T15:00:00.000Z" },
      { score: 95 },
    );
    const museum = ranked(
      { title: "Museum", indoor_outdoor: "indoor", starts_at: "2026-12-12T15:00:00.000Z" },
      { score: 70 },
    );
    const library = ranked(
      { title: "Library", indoor_outdoor: "indoor", starts_at: "2026-12-12T15:30:00.000Z" },
      { score: 65 },
    );
    const day = planDay("2026-12-12", [outside, museum, library], wet, opts);
    expect(day.stops[0]?.ranked.event.title).toBe("Museum");
    expect(day.rainPlan.map((r) => r.event.title)).toContain("Library");
    const planned = day.stops.find((s) => s.ranked.event.title === "Farm hayride");
    if (planned) expect(planned.warnings.join(" ")).toMatch(/Outdoors/);
  });

  it("formats clock times", () => {
    expect(clock(0)).toBe("12:00 am");
    expect(clock(13 * 60 + 5)).toBe("1:05 pm");
  });
});

describe("registration radar", () => {
  it("lists recommended outings that need booking, grouped by show, from tomorrow on", () => {
    const today = "2026-12-09";
    const a = ranked({
      title: "Frozen",
      registration: "required",
      starts_at: "2026-12-11T19:00:00Z",
    });
    const b = ranked({
      title: "Frozen",
      registration: "required",
      starts_at: "2026-12-12T19:00:00Z",
    });
    const now = ranked({
      title: "Today show",
      registration: "required",
      starts_at: "2026-12-09T19:00:00Z",
    });
    const free = ranked({ title: "Drop by" });
    const opens = ranked({
      title: "Camp",
      registration: "required",
      registration_opens_at: "2026-12-15",
      starts_at: "2027-01-20T15:00:00Z",
    });
    const items = registrationRadar([a, b, now, free, opens], today);
    expect(items.map((i) => i.ranked.event.title)).toEqual(["Frozen", "Camp"]);
    expect(items[0]?.moreDates).toEqual(["2026-12-12"]);
    const twice = ranked({
      title: "Frozen",
      registration: "required",
      starts_at: "2026-12-12T23:00:00Z",
    });
    const again = registrationRadar([a, b, twice], today);
    expect(again[0]?.moreDates).toEqual(["2026-12-12"]);
    expect(items[1]).toMatchObject({ kind: "opens", when: "2026-12-15", daysLeft: 6 });
  });
});

class FakeSmtp extends Duplex {
  lines: string[] = [];
  private inData = false;
  constructor() {
    super();
    setImmediate(() => this.push("220 fake ESMTP\r\n"));
  }
  override _read(): void {}
  override _write(chunk: Buffer, _e: BufferEncoding, done: () => void): void {
    const text = chunk.toString();
    this.lines.push(text);
    const say = (s: string) => setImmediate(() => this.push(s));
    if (this.inData) {
      if (text.endsWith("\r\n.\r\n")) {
        this.inData = false;
        say("250 queued\r\n");
      }
    } else if (text.startsWith("EHLO")) say("250-fake\r\n250 AUTH PLAIN\r\n");
    else if (text.startsWith("AUTH PLAIN")) {
      const decoded = Buffer.from(text.slice(11).trim(), "base64").toString();
      say(decoded === "\0me@example.com\0app-pass" ? "235 ok\r\n" : "535 bad credentials\r\n");
    } else if (text.startsWith("DATA")) {
      this.inData = true;
      say("354 go\r\n");
    } else if (text.startsWith("QUIT")) say("221 bye\r\n");
    else say("250 ok\r\n");
    done();
  }
}

describe("SMTP and digest", () => {
  it("checks addresses and encodes non-ASCII subjects", () => {
    expect(() => checkAddress("not an address")).toThrow(SmtpError);
    expect(() => checkAddress("a@b.co>\r\nRCPT TO:<x@y.z")).toThrow(SmtpError);
    expect(encodeHeader("Plain")).toBe("Plain");
    expect(encodeHeader("Snow ☃")).toMatch(/^=\?UTF-8\?B\?/);
    expect(() => encodeHeader("a\r\nBcc: x@y.z")).toThrow(SmtpError);
  });

  it("builds a message with text, HTML and an .ics attachment", () => {
    const msg = buildMessage(
      {
        from: "me@example.com",
        to: "me@example.com",
        subject: "Hi",
        text: "t",
        html: "<p>h</p>",
        attachments: [
          { filename: "w.ics", contentType: "text/calendar", content: "BEGIN:VCALENDAR" },
        ],
      },
      new Date("2026-12-09T12:00:00Z"),
      "seed",
    );
    expect(msg).toContain('Content-Type: multipart/mixed; boundary="mixed-seed"');
    expect(msg).toContain("text/plain; charset=utf-8");
    expect(msg).toContain('filename="w.ics"');
    expect(msg).toContain(Buffer.from("BEGIN:VCALENDAR").toString("base64"));
  });

  it("sends through a fake server and records when", async () => {
    const server = new FakeSmtp();
    const s = settingsSchema.parse({
      digest: { enabled: true, from: "me@example.com", to: "me@example.com" },
    });
    const digest = {
      subject: "Outings",
      text: ".starts with a dot\nok",
      html: "<p>x</p>",
      ics: null,
    };
    const dir = (await import("node:os")).tmpdir();
    const stampDir = (await import("node:fs")).mkdtempSync(`${dir}/outings-digest-`);
    await sendDigest(
      digest,
      s,
      "app-pass",
      stampDir,
      new Date("2026-12-09T12:00:00Z"),
      async () => new SmtpClient(server),
    );
    const all = server.lines.join("");
    expect(all).toContain("MAIL FROM:<me@example.com>");
    expect(all).not.toContain("app-pass");
    expect(isDigestDue(s, stampDir, new Date("2026-12-12T12:00:00Z"))).toBe(false);
    expect(isDigestDue(s, stampDir, new Date("2026-12-16T12:00:00Z"))).toBe(true);
  });

  it("refuses to send without addresses or a password", async () => {
    const digest = { subject: "x", text: "x", html: "x", ics: null };
    await expect(
      sendDigest(digest, settingsSchema.parse({}), "p", ".", new Date()),
    ).rejects.toThrow(/digest.from/);
    const s = settingsSchema.parse({ digest: { from: "me@example.com", to: "me@example.com" } });
    await expect(sendDigest(digest, s, null, ".", new Date())).rejects.toThrow(/app password/);
  });

  it("is never due while turned off", () => {
    expect(isDigestDue(settingsSchema.parse({}), ".", new Date())).toBe(false);
  });

  it("composes a digest with calendar links, escaping listing text", () => {
    const r = ranked({ title: "Tea & <Cookies>", cost_text: "Free!" });
    const d = composeDigest({
      kidName: "Kid",
      today: "2026-12-09",
      timeZone: "America/New_York",
      plan: [planDay("2026-12-12", [r], null, opts)],
      radar: [],
      picks: [r],
      boardUrl: "http://localhost:4517",
    });
    expect(d.subject).toBe("Outings for Kid: 1 weekend pick");
    expect(d.html).toContain("Tea &#38; &#60;Cookies&#62;");
    expect(d.html).not.toContain("<Cookies>");
    expect(d.text).toContain("calendar.google.com");
    expect(d.html).toContain(`#/event/${r.event.id}`);
    expect(d.ics).toContain("BEGIN:VEVENT");
    expect(escapeHtml(`"'`)).toBe("&#34;&#39;");
  });
});
