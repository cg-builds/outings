import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FetchError, PoliteFetcher, USER_AGENT } from "../src/fetch/polite.ts";
import { parseRobots } from "../src/fetch/robots.ts";

describe("parseRobots", () => {
  it("uses the * group and the longest matching rule", () => {
    const rules = parseRobots(
      `User-agent: *
Disallow: /wp-admin/
Allow: /wp-admin/admin-ajax.php
Disallow: /mc-events/

User-agent: GPTBot
Disallow: /`,
      "OutingsBot",
    );
    expect(rules.allows("/feed/my-calendar-ics/?yr=2027&month=1")).toBe(true);
    expect(rules.allows("/mc-events/pre-k-storytime/")).toBe(false);
    expect(rules.allows("/wp-admin/admin-ajax.php")).toBe(true);
    expect(rules.allows("/wp-admin/options.php")).toBe(false);
  });

  it("prefers a group naming our bot, and an empty Disallow allows all", () => {
    const rules = parseRobots(
      "User-agent: *\nDisallow: /\n\nUser-agent: OutingsBot\nDisallow:\n",
      "OutingsBot",
    );
    expect(rules.allows("/anything")).toBe(true);
  });

  it("supports * and $ in patterns", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /*.pdf$\n", "OutingsBot");
    expect(rules.allows("/files/a.pdf")).toBe(false);
    expect(rules.allows("/files/a.pdf?x=1")).toBe(true);
  });
});

interface Call {
  url: string;
  headers: Record<string, string>;
  at: number;
}

/** A fake network with a fake clock, so tests never touch the internet or wait. */
function harness(responder: (url: string, headers: Record<string, string>) => Response) {
  let clock = 1_000_000;
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers, at: clock });
    return responder(url, headers);
  }) as typeof fetch;
  const fetcher = new PoliteFetcher({
    cacheDir: mkdtempSync(join(tmpdir(), "outings-cache-")),
    minIntervalMs: 1000,
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  return { fetcher, calls, sleeps, advance: (ms: number) => (clock += ms) };
}

const robotsTxt = "User-agent: *\nDisallow: /private/\n";

describe("PoliteFetcher", () => {
  it("sends the named user agent, checks robots.txt once, and refuses disallowed paths", async () => {
    const h = harness((url) =>
      url.endsWith("/robots.txt") ? new Response(robotsTxt) : new Response("ok"),
    );
    const result = await h.fetcher.get("https://example.org/feed");
    expect(result).toMatchObject({ status: 200, body: "ok", fromCache: false });
    await expect(h.fetcher.get("https://example.org/private/x")).rejects.toThrow(
      /robots.txt asks bots not to fetch/,
    );
    expect(h.calls.filter((c) => c.url.endsWith("/robots.txt"))).toHaveLength(1);
    expect(h.calls[1]?.headers["User-Agent"]).toBe(USER_AGENT);
  });

  it("waits at least the interval between requests to one host", async () => {
    const h = harness(() => new Response("ok"));
    await h.fetcher.get("https://example.org/a");
    await h.fetcher.get("https://example.org/b");
    const times = h.calls.map((c) => c.at);
    for (let i = 1; i < times.length; i++) {
      expect((times[i] as number) - (times[i - 1] as number)).toBeGreaterThanOrEqual(1000);
    }
  });

  it("revalidates with ETag and serves the cached body on 304", async () => {
    const h = harness((url, headers) => {
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      if (headers["If-None-Match"] === '"v1"') return new Response(null, { status: 304 });
      return new Response("fresh body", { headers: { ETag: '"v1"' } });
    });
    await h.fetcher.get("https://example.org/feed");
    h.advance(5000);
    const second = await h.fetcher.get("https://example.org/feed");
    expect(second).toMatchObject({ status: 304, body: "fresh body", fromCache: true });
    expect(h.calls.at(-1)?.headers["If-None-Match"]).toBe('"v1"');
  });

  it("serves a young cached copy without asking when maxAgeMs allows", async () => {
    const h = harness(() => new Response("page"));
    await h.fetcher.get("https://example.org/p", { maxAgeMs: 60_000 });
    const before = h.calls.length;
    h.advance(10_000);
    const again = await h.fetcher.get("https://example.org/p", { maxAgeMs: 60_000 });
    expect(again.fromCache).toBe(true);
    expect(h.calls.length).toBe(before);
  });

  it("turns HTTP errors into FetchError with the status", async () => {
    const h = harness((url) =>
      url.endsWith("/robots.txt") ? new Response("") : new Response("nope", { status: 503 }),
    );
    const err = await h.fetcher.get("https://example.org/feed").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchError);
    expect(err).toMatchObject({
      status: 503,
      message: "https://example.org/feed answered HTTP 503",
    });
  });
});
