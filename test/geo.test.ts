import { beforeEach, describe, expect, it } from "vitest";
import { settingsSchema } from "../src/config/schema.ts";
import { syncSourcesTable } from "../src/db/events.ts";
import { type Db, openDb } from "../src/db/index.ts";
import { estimateDriveMinutes, straightLineMiles } from "../src/geo/distance.ts";
import {
  cleanAddress,
  Geocoder,
  geocodeEvents,
  placeQueries,
  resolveHome,
} from "../src/geo/geocode.ts";
import { FixtureFetcher, makeSource } from "./helpers.ts";

const HYDE_PARK = { lat: 41.7847, lng: -73.9332 };
const POUGHKEEPSIE = { lat: 41.7004, lng: -73.921 };
const RHINEBECK = { lat: 41.9267604, lng: -73.912763 };

describe("distance", () => {
  it("measures a straight line in miles", () => {
    expect(straightLineMiles(HYDE_PARK, POUGHKEEPSIE)).toBeCloseTo(5.86, 1);
    expect(straightLineMiles(HYDE_PARK, HYDE_PARK)).toBe(0);
  });

  it("estimates drive minutes with the road factor", () => {
    const opts = { road_factor: 1.3, average_mph: 40 };
    // 5.86 mi * 1.3 = 7.6 road miles at 40 mph = 11.4 min
    expect(estimateDriveMinutes(HYDE_PARK, POUGHKEEPSIE, opts)).toBe(11);
    expect(estimateDriveMinutes(HYDE_PARK, HYDE_PARK, opts)).toBe(0);
    expect(estimateDriveMinutes(HYDE_PARK, POUGHKEEPSIE, { ...opts, road_factor: 2 })).toBe(18);
  });
});

describe("place queries", () => {
  it("cleans unit numbers and ZIP+4", () => {
    expect(cleanAddress("75 Mills Mansion Dr. #1, Staatsburg, NY 12580")).toBe(
      "75 Mills Mansion Dr., Staatsburg, NY 12580",
    );
    expect(cleanAddress("661 Route 308, Rhinebeck, NY 12572-0148")).toBe(
      "661 Route 308, Rhinebeck, NY 12572",
    );
    expect(cleanAddress("10 Main St Suite 4, Beacon, NY")).toBe("10 Main St, Beacon, NY");
  });

  it("tries address, then venue and town, then town", () => {
    expect(
      placeQueries({
        address: "2 Main Street, Hyde Park",
        venue_name: "Library",
        town: "Hyde Park",
      }),
    ).toEqual(["2 main street, hyde park, ny", "library, hyde park, ny", "hyde park, ny"]);
  });

  it("keeps a written state and finds an address packed into the venue name", () => {
    expect(
      placeQueries({
        address: null,
        venue_name: "Hyde Park Library Annex 2 Main St Hyde Park New York 12538",
        town: null,
      }),
    ).toEqual(["2 main st hyde park new york 12538"]);
    expect(
      placeQueries({ address: "1 Elm St, Hartford, CT 06103", venue_name: null, town: null }),
    ).toEqual(["1 elm st, hartford, ct 06103"]);
    expect(placeQueries({ address: null, venue_name: null, town: null })).toEqual([]);
  });
});

describe("geocoder", () => {
  let db: Db;
  let fetcher: FixtureFetcher;
  const settings = settingsSchema.parse({});

  beforeEach(() => {
    db = openDb(":memory:");
    fetcher = new FixtureFetcher((url) =>
      url.searchParams.get("q") === "rhinebeck, ny"
        ? "nominatim/rhinebeck-ny.json"
        : "nominatim/no-match.json",
    );
  });

  it("looks a place up once and then answers from the database", async () => {
    const geocoder = new Geocoder(db, fetcher, settings);
    expect(await geocoder.locate("Rhinebeck,  NY")).toEqual(RHINEBECK);
    expect(await geocoder.locate("rhinebeck, ny")).toEqual(RHINEBECK);
    expect(fetcher.requested).toHaveLength(1);
    expect(fetcher.requested[0]).toContain("format=jsonv2");
    expect(geocoder.cached("RHINEBECK, NY")?.status).toBe("ok");
  });

  it("remembers misses for 30 days", async () => {
    let clock = new Date("2026-12-09T12:00:00Z");
    const geocoder = new Geocoder(db, fetcher, settings, () => clock);
    expect(await geocoder.locate("Nowhere Barn, NY")).toBeNull();
    expect(await geocoder.locate("Nowhere Barn, NY")).toBeNull();
    expect(fetcher.requested).toHaveLength(1);
    clock = new Date("2027-01-10T12:00:00Z");
    await geocoder.locate("Nowhere Barn, NY");
    expect(fetcher.requested).toHaveLength(2);
  });

  it("does nothing over the network when turned off", async () => {
    const off = settingsSchema.parse({ geocoding: { enabled: false } });
    const geocoder = new Geocoder(db, fetcher, off);
    expect(await geocoder.locate("Rhinebeck, NY")).toBeNull();
    expect(fetcher.requested).toHaveLength(0);
  });

  it("uses home coordinates from settings without a lookup", async () => {
    const withHome = settingsSchema.parse({ home: { label: "Home", lat: 41.78, lng: -73.93 } });
    const geocoder = new Geocoder(db, fetcher, withHome);
    expect(await resolveHome(geocoder, withHome)).toEqual({ lat: 41.78, lng: -73.93 });
    expect(fetcher.requested).toHaveLength(0);
  });

  it("fills event coordinates, falling back to the town", async () => {
    syncSourcesTable(db, [makeSource({ id: "s", adapter: "ics" })], "2026-12-09T00:00:00Z");
    const insert = db.prepare(
      `INSERT INTO events (source_id, source_event_key, title, starts_at, venue_name, town,
        extraction_method, content_hash, first_seen, last_seen)
       VALUES ('s', ?, 'T', '2026-12-20T15:00:00Z', ?, ?, 'feed', 'h', 'x', 'x')`,
    );
    insert.run("a", "Center for Performing Arts", "Rhinebeck");
    insert.run("b", "Center for Performing Arts", "Rhinebeck");
    insert.run("c", "Mystery Hall", null);
    const report = await geocodeEvents(new Geocoder(db, fetcher, settings), db, "2026-12-09");
    expect(report).toEqual({ located: 2, unknown: 1, lookups: 2 });
    const row = db.prepare("SELECT lat, lng FROM events WHERE source_event_key = 'a'").get();
    expect(row).toEqual({ lat: RHINEBECK.lat, lng: RHINEBECK.lng });
  });
});
