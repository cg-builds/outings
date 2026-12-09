import { z } from "zod";
import type { Settings } from "../config/schema.ts";
import type { Db } from "../db/index.ts";
import type { Fetcher } from "../fetch/polite.ts";
import type { LatLng } from "./distance.ts";

const NOMINATIM = "https://nominatim.openstreetmap.org/search";
/** A miss is asked again after this long, in case the map gained the place. */
const RETRY_MISS_MS = 30 * 24 * 60 * 60 * 1000;

const answerSchema = z.array(
  z.object({ lat: z.string(), lon: z.string(), display_name: z.string().optional() }).passthrough(),
);

export interface PlaceRow {
  query: string;
  status: "ok" | "not_found";
  lat: number | null;
  lng: number | null;
}

/** Normalizes query text so "2 Main St " and "2 main st" share a cache row. */
export function normalizeQuery(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Drops what trips up the geocoder: unit numbers ("#1", "Suite 4") and ZIP+4 suffixes. */
export function cleanAddress(text: string): string {
  return text
    .replace(/\s*(#|\b(suite|ste|unit|apt)\.?\s*)\w+\b/gi, "")
    .replace(/\b(\d{5})-\d{4}\b/g, "$1")
    .replace(/\s+,/g, ",")
    .trim();
}

/**
 * Places to try for an event, most precise first: the street address, then venue and town, then
 * the town alone. When a source packs the address into the venue name ("Library Annex 2 Main St
 * Hyde Park New York 12538"), the part from the house number on is tried too. NY is assumed only
 * when no state is written, since all sources so far are in NY; a source pack for another state
 * can include the state in its addresses.
 */
export function placeQueries(event: {
  address: string | null;
  venue_name: string | null;
  town: string | null;
}): string[] {
  const withState = (s: string) =>
    /\b[A-Z]{2}\b(\s+\d{5})?\s*$/.test(s) || /\bNew York\b/i.test(s) ? s : `${s}, NY`;
  const out: string[] = [];
  if (event.address) out.push(withState(cleanAddress(event.address)));
  if (event.venue_name && event.town) out.push(withState(`${event.venue_name}, ${event.town}`));
  if (event.venue_name && !event.address) {
    const street = /\b\d+\s+\D.*$/.exec(event.venue_name)?.[0];
    if (street) out.push(withState(cleanAddress(street)));
  }
  if (event.town) out.push(withState(event.town));
  return [...new Set(out.map(normalizeQuery))];
}

export class Geocoder {
  private readonly db: Db;
  private readonly fetcher: Fetcher;
  private readonly enabled: boolean;
  private readonly now: () => Date;
  lookups = 0;

  constructor(db: Db, fetcher: Fetcher, settings: Settings, now: () => Date = () => new Date()) {
    this.db = db;
    this.fetcher = fetcher;
    this.enabled = settings.geocoding.enabled;
    this.now = now;
  }

  cached(query: string): PlaceRow | undefined {
    return this.db
      .prepare("SELECT query, status, lat, lng FROM places WHERE query = ?")
      .get(normalizeQuery(query)) as PlaceRow | undefined;
  }

  /** Cached answer, or one Nominatim request when allowed. Null when the place is unknown. */
  async locate(query: string): Promise<LatLng | null> {
    const key = normalizeQuery(query);
    const row = this.db
      .prepare("SELECT status, lat, lng, looked_up_at FROM places WHERE query = ?")
      .get(key) as (PlaceRow & { looked_up_at: string }) | undefined;
    if (row?.status === "ok" && row.lat !== null && row.lng !== null) {
      return { lat: row.lat, lng: row.lng };
    }
    const missIsFresh =
      row?.status === "not_found" &&
      this.now().getTime() - Date.parse(row.looked_up_at) < RETRY_MISS_MS;
    if (missIsFresh || !this.enabled) return null;

    const url = new URL(NOMINATIM);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("limit", "1");
    url.searchParams.set("countrycodes", "us");
    url.searchParams.set("q", key);
    this.lookups++;
    const result = await this.fetcher.get(url.toString(), {
      accept: "application/json",
      publicApi: true,
    });
    const parsed = answerSchema.safeParse(JSON.parse(result.body));
    const first = parsed.success ? parsed.data[0] : undefined;
    const lat = first ? Number(first.lat) : Number.NaN;
    const lng = first ? Number(first.lon) : Number.NaN;
    const found = Number.isFinite(lat) && Number.isFinite(lng);
    this.db
      .prepare(
        `INSERT INTO places (query, status, lat, lng, display_name, provider, looked_up_at)
         VALUES (?, ?, ?, ?, ?, 'nominatim', ?)
         ON CONFLICT (query) DO UPDATE SET status = excluded.status, lat = excluded.lat,
           lng = excluded.lng, display_name = excluded.display_name,
           looked_up_at = excluded.looked_up_at`,
      )
      .run(
        key,
        found ? "ok" : "not_found",
        found ? lat : null,
        found ? lng : null,
        first?.display_name ?? null,
        this.now().toISOString(),
      );
    return found ? { lat, lng } : null;
  }

  /** First query in the list that resolves. */
  async locateFirst(queries: string[]): Promise<LatLng | null> {
    for (const q of queries) {
      const hit = await this.locate(q);
      if (hit) return hit;
    }
    return null;
  }
}

export interface GeocodeReport {
  located: number;
  unknown: number;
  lookups: number;
}

/**
 * Fills lat / lng on upcoming events that have none, from the cache or Nominatim. Each distinct
 * place is looked up once; Nominatim's policy is at most one request per second, which the
 * fetcher enforces per host.
 */
export async function geocodeEvents(
  geocoder: Geocoder,
  db: Db,
  today: string,
): Promise<GeocodeReport> {
  const rows = db
    .prepare(
      `SELECT id, address, venue_name, town FROM events
       WHERE lat IS NULL AND COALESCE(ends_at, starts_at) >= ?`,
    )
    .all(today) as {
    id: number;
    address: string | null;
    venue_name: string | null;
    town: string | null;
  }[];
  const update = db.prepare("UPDATE events SET lat = ?, lng = ? WHERE id = ?");
  const memo = new Map<string, LatLng | null>();
  let located = 0;
  for (const row of rows) {
    const queries = placeQueries(row);
    const key = queries.join("|");
    if (!memo.has(key)) memo.set(key, await geocoder.locateFirst(queries));
    const hit = memo.get(key);
    if (hit) {
      update.run(hit.lat, hit.lng, row.id);
      located++;
    }
  }
  return { located, unknown: rows.length - located, lookups: geocoder.lookups };
}

/** Home from settings, geocoding the label when no coordinates are given. */
export async function resolveHome(geocoder: Geocoder, settings: Settings): Promise<LatLng | null> {
  const { lat, lng, label } = settings.home;
  if (lat !== null && lng !== null) return { lat, lng };
  return geocoder.locate(label);
}
