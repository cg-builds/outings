import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tecRestAdapter } from "../src/adapters/tec-rest.ts";
import type { Adapter } from "../src/adapters/types.ts";
import {
  type AdapterName,
  adapterNames,
  settingsSchema,
  sourceSchema,
} from "../src/config/schema.ts";
import { openDb } from "../src/db/index.ts";
import { looksKidFriendly } from "../src/events/kid-filter.ts";
import { blankEvent } from "../src/events/model.ts";
import { parseMonthDay, parseTimeRange } from "../src/events/time-text.ts";
import { FetchError, type GetOptions, PoliteFetcher } from "../src/fetch/polite.ts";
import { parseRobots } from "../src/fetch/robots.ts";
import { runSync, sourceFetcher, withTimeout } from "../src/sync/run.ts";
import { FixtureFetcher, makeSource } from "./helpers.ts";

describe("parseTimeRange", () => {
  it.each([
    ["10am-3pm", "10:00:00", "15:00:00"],
    ["1-3pm", "13:00:00", "15:00:00"],
    ["11-1pm", "11:00:00", "13:00:00"],
    ["10:15-11:15am", "10:15:00", "11:15:00"],
    ["5:30-7PM", "17:30:00", "19:00:00"],
    ["10:00 - 11:00 am", "10:00:00", "11:00:00"],
    ["10:00am - 11:00am", "10:00:00", "11:00:00"],
    ["Noon to 2 p.m.", "12:00:00", "14:00:00"],
    ["02:00 PM - 02:45 PM", "14:00:00", "14:45:00"],
  ])("%s", (text, start, end) => {
    expect(parseTimeRange(text)).toEqual({ start, end });
  });

  it("reads a lone time and refuses bare numbers", () => {
    expect(parseTimeRange("Starts at 7pm")).toEqual({ start: "19:00:00", end: null });
    expect(parseTimeRange("Room 10")).toBeNull();
    expect(parseTimeRange("All day")).toBeNull();
  });
});

describe("parseMonthDay", () => {
  it("reads month names with and without a year, rolling into next year", () => {
    expect(parseMonthDay("Thursday, Dec. 10, 10am", "2026-12-09")).toBe("2026-12-10");
    expect(parseMonthDay("Friday, January 8", "2026-12-09")).toBe("2027-01-08");
    expect(parseMonthDay("Thursday, December 10, 2026 at 10:00am", "2026-01-01")).toBe(
      "2026-12-10",
    );
    expect(parseMonthDay("Feb 30", "2026-12-09")).toBeNull();
    expect(parseMonthDay("no date", "2026-12-09")).toBeNull();
  });
});

describe("looksKidFriendly", () => {
  const base = {
    description: null,
    categories: [],
    age_min_months: null,
    age_max_months: null,
    age_text: null,
  };
  it("keeps kid words, kid ages and age phrases; drops grown-up only listings", () => {
    expect(looksKidFriendly({ ...base, title: "Toddler Storytime" })).toBe(true);
    expect(
      looksKidFriendly({ ...base, title: "Winterfest", description: "Fun for the whole family" }),
    ).toBe(true);
    expect(
      looksKidFriendly({ ...base, title: "Show", age_min_months: 36, age_max_months: 60 }),
    ).toBe(true);
    expect(looksKidFriendly({ ...base, title: "Workshop for ages 6 to 10" })).toBe(true);
    expect(looksKidFriendly({ ...base, title: "Paula Poundstone" })).toBe(false);
    expect(looksKidFriendly({ ...base, title: "Family Wine Tasting" })).toBe(false);
    expect(looksKidFriendly({ ...base, title: "Comedy Night", age_min_months: 252 })).toBe(false);
    expect(looksKidFriendly({ ...base, title: "Senior Exercise for families" })).toBe(false);
    expect(looksKidFriendly({ ...base, title: "Bingo", age_min_months: 600 })).toBe(false);
  });
});

describe("Hudson Valley tourism with kid_filter", () => {
  it("keeps the family events from the whole region's calendar", async () => {
    const db = openDb(":memory:");
    const source = makeSource({
      id: "hudson-valley-tourism",
      adapter: "tec-rest",
      url: "https://travelhudsonvalley.com/wp-json/tribe/events/v1/events",
      kid_filter: true,
    });
    const fetcher = new FixtureFetcher(() => "travelhudsonvalley/events.json");
    const report = await runSync({
      db,
      sources: [source],
      settings: settingsSchema.parse({}),
      fetcher,
      trigger: "manual",
      now: () => new Date("2026-12-10T12:00:00Z"),
      adapters: { ...allNever(), "tec-rest": tecRestAdapter },
    });
    const titles = (db.prepare("SELECT title FROM events").all() as { title: string }[]).map(
      (r) => r.title,
    );
    expect(titles).toEqual(expect.arrayContaining(["WinterFest", "Annie: The Musical"]));
    expect(titles).not.toContain("Bardavon 1869 Opera House Presents Paula Poundstone");
    expect(report.sources[0]?.message).toMatch(/left out \d+ events not meant for kids/);
    expect(report.sources[0]?.status).not.toBe("failed");
  });
});

function allNever(): Record<AdapterName, Adapter> {
  const never: Adapter = async () => ({ events: [], httpStatus: null, notes: [] });
  return Object.fromEntries(adapterNames.map((n) => [n, never])) as Record<AdapterName, Adapter>;
}

describe("per-source safety", () => {
  it("withTimeout rejects slow work with the message", async () => {
    const slow = new Promise((resolve) => setTimeout(resolve, 500));
    await expect(withTimeout(slow, 20, "too slow")).rejects.toThrow("too slow");
    await expect(withTimeout(Promise.resolve(1), 1000, "x")).resolves.toBe(1);
  });

  it("a hanging source fails alone and the next one still runs", async () => {
    const db = openDb(":memory:");
    const hang: Adapter = () => new Promise(() => undefined);
    const ok: Adapter = async () => ({
      events: [
        blankEvent({
          source_event_key: "a",
          title: "Storytime",
          starts_at: "2026-12-20",
          extraction_method: "feed",
        }),
      ],
      httpStatus: 200,
      notes: [],
    });
    const slowSource = { ...makeSource({ id: "slow", adapter: "ics" }), timeout_seconds: 0.05 };
    const report = await runSync({
      db,
      sources: [slowSource, makeSource({ id: "fine", adapter: "tec-rest" })],
      settings: settingsSchema.parse({}),
      fetcher: new FixtureFetcher(() => null),
      trigger: "manual",
      now: () => new Date("2026-12-10T12:00:00Z"),
      adapters: { ...allNever(), ics: hang, "tec-rest": ok },
    });
    expect(report.status).toBe("partial");
    expect(report.sources[0]).toMatchObject({
      status: "failed",
      message: expect.stringMatching(/gave up after/),
    });
    expect(report.sources[1]).toMatchObject({ status: "ok", found: 1 });
  });

  it("owner-approved robots needs a daily or slower refresh", () => {
    const base = {
      id: "pok",
      name: "P",
      adapter: "librarymarket",
      url: "https://p.example/events/list",
    };
    expect(sourceSchema.safeParse({ ...base, robots: "owner-approved" }).success).toBe(false);
    expect(
      sourceSchema.safeParse({ ...base, robots: "owner-approved", refresh_hours: 24 }).success,
    ).toBe(true);
  });

  it("sourceFetcher adds the cache age and robots choice to every request", async () => {
    const seen: GetOptions[] = [];
    const inner = {
      async get(url: string, options: GetOptions = {}) {
        seen.push(options);
        return { url, status: 200, body: "", fromCache: false };
      },
    };
    const source = sourceSchema.parse({
      id: "pok",
      name: "P",
      adapter: "librarymarket",
      url: "https://p.example/events/list",
      robots: "owner-approved",
      refresh_hours: 24,
    });
    await sourceFetcher(inner, source).get("https://p.example/events/list", {
      accept: "text/html",
    });
    expect(seen[0]).toMatchObject({
      accept: "text/html",
      maxAgeMs: 86_400_000,
      ignoreRobots: true,
    });
    const plain = makeSource({ adapter: "ics" });
    expect(sourceFetcher(inner, plain)).toBe(inner);
  });
});

/** A fake network with a fake clock, like the one in fetch.test.ts. */
function harness(
  responder: (url: string, headers: Record<string, string>) => Response | Promise<Response>,
) {
  let clock = 1_000_000;
  const calls: { url: string; headers: Record<string, string>; at: number }[] = [];
  const sleeps: number[] = [];
  const fetcher = new PoliteFetcher({
    cacheDir: mkdtempSync(join(tmpdir(), "outings-cache-")),
    minIntervalMs: 1000,
    fetchImpl: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, headers, at: clock });
      return responder(url, headers);
    }) as typeof fetch,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  return { fetcher, calls, sleeps, advance: (ms: number) => (clock += ms) };
}

describe("PoliteFetcher robustness", () => {
  it("reads Crawl-delay for our group", () => {
    expect(parseRobots("User-agent: *\nCrawl-delay: 20\n", "OutingsBot").crawlDelaySeconds).toBe(
      20,
    );
    expect(parseRobots("User-agent: *\nCrawl-delay: 900\n", "OutingsBot").crawlDelaySeconds).toBe(
      60,
    );
    expect(parseRobots("User-agent: *\nDisallow:\n", "OutingsBot").crawlDelaySeconds).toBeNull();
  });

  it("waits the site's Crawl-delay between requests", async () => {
    const h = harness((url) =>
      url.endsWith("/robots.txt")
        ? new Response("User-agent: *\nCrawl-delay: 20\n")
        : new Response("ok"),
    );
    await h.fetcher.get("https://lib.example/a");
    await h.fetcher.get("https://lib.example/b");
    const pages = h.calls.filter((c) => !c.url.endsWith("/robots.txt"));
    expect((pages[1]?.at ?? 0) - (pages[0]?.at ?? 0)).toBeGreaterThanOrEqual(20_000);
  });

  it("retries a 503 with backoff, then succeeds", async () => {
    let n = 0;
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      n++;
      return n < 3 ? new Response("busy", { status: 503 }) : new Response("ok");
    });
    const r = await h.fetcher.get("https://busy.example/feed");
    expect(r.body).toBe("ok");
    expect(n).toBe(3);
    expect(h.sleeps).toEqual(expect.arrayContaining([2000, 4000]));
  });

  it("honours Retry-After on 429", async () => {
    let n = 0;
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      n++;
      return n === 1
        ? new Response("", { status: 429, headers: { "Retry-After": "7" } })
        : new Response("ok");
    });
    await h.fetcher.get("https://rate.example/feed");
    expect(h.sleeps).toContain(7000);
  });

  it("does not retry a 404", async () => {
    let n = 0;
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      n++;
      return new Response("", { status: 404 });
    });
    await expect(h.fetcher.get("https://gone.example/feed")).rejects.toBeInstanceOf(FetchError);
    expect(n).toBe(1);
  });

  it("serves a recent cached copy when the server stays down, and says so once", async () => {
    let down = false;
    const h = harness((url) => {
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      if (down) throw new TypeError("fetch failed");
      return new Response("saved body");
    });
    await h.fetcher.get("https://flaky.example/feed");
    down = true;
    h.advance(60 * 60 * 1000);
    const r = await h.fetcher.get("https://flaky.example/feed");
    expect(r).toMatchObject({ body: "saved body", fromCache: true, stale: true });
    const notes = h.fetcher.drainNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/flaky.example could not be reached/);
    expect(h.fetcher.drainNotes()).toEqual([]);
  });

  it("sends extra headers but keeps them out of errors", async () => {
    const h = harness((url) =>
      url.endsWith("/robots.txt") ? new Response("") : new Response("no", { status: 403 }),
    );
    const err = await h.fetcher
      .get("https://api.example/v1/events", {
        publicApi: true,
        headers: { "X-Api-Key": "secret-k" },
      })
      .catch((e: unknown) => e as Error);
    expect(h.calls[0]?.headers["X-Api-Key"]).toBe("secret-k");
    expect(h.calls[0]?.headers["User-Agent"]).toMatch(/^OutingsBot/);
    expect(String((err as Error).message)).not.toContain("secret-k");
  });

  it("owner-approved sources skip robots.txt but keep the user agent", async () => {
    const h = harness((url) =>
      url.endsWith("/robots.txt")
        ? new Response("User-agent: *\nDisallow: /\n")
        : new Response("ok"),
    );
    await expect(h.fetcher.get("https://strict.example/events/list")).rejects.toThrow(/robots.txt/);
    const r = await h.fetcher.get("https://strict.example/events/list", { ignoreRobots: true });
    expect(r.body).toBe("ok");
    expect(h.calls.at(-1)?.headers["User-Agent"]).toMatch(/^OutingsBot/);
  });
});
