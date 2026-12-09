import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AdapterContext } from "../src/adapters/types.ts";
import { type SourceConfig, settingsSchema, sourceSchema } from "../src/config/schema.ts";
import { FetchError, type Fetcher, type FetchResult } from "../src/fetch/polite.ts";

export const fixturesDir = join(import.meta.dirname, "fixtures");

export function fixture(path: string): string {
  return readFileSync(join(fixturesDir, path), "utf8");
}

/** Serves saved responses. route returns a fixture path, inline text ({ body }), or null for 404. */
export class FixtureFetcher implements Fetcher {
  readonly requested: string[] = [];
  private readonly route: (url: URL) => string | { body: string } | null;
  constructor(route: (url: URL) => string | { body: string } | null) {
    this.route = route;
  }

  async get(url: string): Promise<FetchResult> {
    this.requested.push(url);
    const target = this.route(new URL(url));
    if (target === null) throw new FetchError(`${url} answered HTTP 404`, url, 404);
    const body = typeof target === "string" ? fixture(target) : target.body;
    return { url, status: 200, body, fromCache: false };
  }
}

export function makeSource(
  overrides: Partial<SourceConfig> & Pick<SourceConfig, "adapter">,
): SourceConfig {
  return sourceSchema.parse({
    id: "test-source",
    name: "Test source",
    url: "https://example.org/feed",
    ...overrides,
  });
}

export function makeContext(
  source: SourceConfig,
  fetcher: Fetcher,
  options: { today?: string; toDate?: string; monthsAhead?: number } = {},
): AdapterContext {
  const today = options.today ?? "2026-12-09";
  return {
    source,
    settings: settingsSchema.parse({ months_ahead: options.monthsAhead ?? 1 }),
    fetcher,
    now: new Date(`${today}T12:00:00Z`),
    fromDate: today,
    toDate: options.toDate ?? "2027-01-31",
  };
}
