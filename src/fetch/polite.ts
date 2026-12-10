import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseRobots, type RobotsRules } from "./robots.ts";

export const USER_AGENT =
  "OutingsBot/0.1 (+https://github.com/cg-builds/outings; personal kids events calendar)";
const AGENT_TOKEN = "OutingsBot";

export interface FetchResult {
  url: string;
  status: number;
  body: string;
  /** True when the body came from the disk cache (304 or still fresh). */
  fromCache: boolean;
}

export interface GetOptions {
  accept?: string;
  /** Serve from cache without asking the server if the cached copy is younger than this. */
  maxAgeMs?: number;
  /**
   * For a documented public API whose own usage policy allows apps to call it (Nominatim).
   * robots.txt is written for crawlers and is not applied; rate limit and user agent still are.
   */
  publicApi?: boolean;
}

/** What adapters depend on. Tests pass a fixture backed fake. */
export interface Fetcher {
  get(url: string, options?: GetOptions): Promise<FetchResult>;
}

export class FetchError extends Error {
  override name = "FetchError";
  readonly url: string;
  readonly status: number | null;
  constructor(message: string, url: string, status: number | null) {
    super(message);
    this.url = url;
    this.status = status;
  }
}

interface CacheEntry {
  url: string;
  status: number;
  etag: string | null;
  lastModified: string | null;
  fetchedAt: string;
  body: string;
}

export interface PoliteFetcherOptions {
  cacheDir: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * HTTP GET that behaves like a good guest: named user agent, one request per interval per host,
 * robots.txt respected, ETag / Last-Modified revalidation, every response cached on disk.
 */
export class PoliteFetcher implements Fetcher {
  private readonly cacheDir: string;
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly lastRequestAt = new Map<string, number>();
  private readonly robots = new Map<string, Promise<RobotsRules>>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: PoliteFetcherOptions) {
    this.cacheDir = options.cacheDir;
    this.minIntervalMs = options.minIntervalMs ?? 1000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get(url: string, options: GetOptions = {}): Promise<FetchResult> {
    // Requests run one at a time, which keeps the per-host gap simple and predictable.
    const run = this.queue.then(() => this.doGet(url, options));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async doGet(url: string, options: GetOptions): Promise<FetchResult> {
    const parsed = new URL(url);
    const cached = this.readCache(url);
    if (cached && options.maxAgeMs !== undefined) {
      const age = this.now() - Date.parse(cached.fetchedAt);
      if (age >= 0 && age < options.maxAgeMs) {
        return { url, status: cached.status, body: cached.body, fromCache: true };
      }
    }

    const rules = options.publicApi ? null : await this.robotsFor(parsed);
    if (rules && !rules.allows(parsed.pathname + parsed.search)) {
      throw new FetchError(`robots.txt asks bots not to fetch ${url}`, url, null);
    }

    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      Accept: options.accept ?? "*/*",
    };
    if (cached?.etag) headers["If-None-Match"] = cached.etag;
    if (cached?.lastModified) headers["If-Modified-Since"] = cached.lastModified;

    const response = await this.request(url, headers);
    if (response.status === 304 && cached) {
      this.writeCache({ ...cached, fetchedAt: new Date(this.now()).toISOString() });
      return { url, status: 304, body: cached.body, fromCache: true };
    }
    const body = await response.text();
    if (!response.ok) {
      throw new FetchError(`${url} answered HTTP ${response.status}`, url, response.status);
    }
    this.writeCache({
      url,
      status: response.status,
      etag: response.headers.get("etag"),
      lastModified: response.headers.get("last-modified"),
      fetchedAt: new Date(this.now()).toISOString(),
      body,
    });
    return { url, status: response.status, body, fromCache: false };
  }

  private async request(url: string, headers: Record<string, string>): Promise<Response> {
    const host = new URL(url).host;
    const last = this.lastRequestAt.get(host);
    if (last !== undefined) {
      const wait = last + this.minIntervalMs - this.now();
      if (wait > 0) await this.sleep(wait);
    }
    this.lastRequestAt.set(host, this.now());
    try {
      return await this.fetchImpl(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = (err as Error).name === "TimeoutError" ? "timed out" : (err as Error).message;
      throw new FetchError(`could not reach ${url}: ${reason}`, url, null);
    }
  }

  private robotsFor(url: URL): Promise<RobotsRules> {
    const key = url.origin;
    let rules = this.robots.get(key);
    if (!rules) {
      rules = this.loadRobots(url);
      this.robots.set(key, rules);
    }
    return rules;
  }

  private async loadRobots(url: URL): Promise<RobotsRules> {
    const robotsUrl = `${url.origin}/robots.txt`;
    try {
      const response = await this.request(robotsUrl, { "User-Agent": USER_AGENT });
      const text = await response.text();
      // 4xx means no rules. A 5xx or network failure also falls back to allow, as most crawlers do.
      return parseRobots(response.ok ? text : "", AGENT_TOKEN);
    } catch {
      return parseRobots("", AGENT_TOKEN);
    }
  }

  private cachePath(url: string): string {
    const host = new URL(url).host.replace(/[^a-z0-9.-]/gi, "_");
    const hash = createHash("sha256").update(url).digest("hex").slice(0, 32);
    return join(this.cacheDir, host, `${hash}.json`);
  }

  private readCache(url: string): CacheEntry | null {
    try {
      const entry = JSON.parse(readFileSync(this.cachePath(url), "utf8")) as CacheEntry;
      return entry.url === url ? entry : null;
    } catch {
      return null;
    }
  }

  private writeCache(entry: CacheEntry): void {
    const file = this.cachePath(entry.url);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(entry));
  }
}
