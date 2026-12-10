import { beforeEach, describe, expect, it } from "vitest";
import { settingsSchema } from "../src/config/schema.ts";
import { syncSourcesTable, upsertEvents } from "../src/db/events.ts";
import { type Db, openDb } from "../src/db/index.ts";
import { blankEvent, type EventInput } from "../src/events/model.ts";
import {
  type DedupCandidate,
  dedupeUpcoming,
  findDuplicates,
  sameEvent,
} from "../src/scoring/dedup.ts";
import { rankUpcoming } from "../src/scoring/rank.ts";
import { findRegulars } from "../src/scoring/recurring.ts";
import {
  ageFit,
  ageInMonths,
  appealScore,
  isClosure,
  napConflict,
  OUT_OF_RANGE,
  requiredScore,
} from "../src/scoring/score.ts";
import { dice, titleTokens } from "../src/scoring/text.ts";
import { makeSource } from "./helpers.ts";

const TZ = "America/New_York";

describe("age", () => {
  it.each([
    ["2023-06-15", "2026-06-15", 36],
    ["2023-06-15", "2026-06-14", 35],
    ["2023-06-15", "2026-12-09", 41],
    ["2024-01-31", "2024-02-29", 0],
    ["2024-01-31", "2024-03-31", 2],
  ])("born %s is %i months on %s", (born, on, months) => {
    expect(ageInMonths(born, on)).toBe(months);
  });

  it.each([
    [36, 36, 59, "match"],
    [36, null, 71, "match"],
    [36, 0, null, "match"],
    [34, 36, 59, "almost"],
    [32, 36, 59, "too_young"],
    [62, 36, 59, "almost"],
    [70, 36, 59, "too_old"],
    [36, null, null, "unknown"],
  ] as const)("%i months vs %s to %s is %s", (age, min, max, fit) => {
    expect(ageFit(age, min, max)).toBe(fit);
  });
});

describe("nap conflict", () => {
  const nap = { start: "13:00", end: "15:00" };
  // 18:00Z is 1 PM in New York in December.
  it("flags an event inside the nap", () => {
    expect(napConflict({ starts_at: "2026-12-12T18:00:00Z", ends_at: null }, nap, 10, TZ)).toBe(
      true,
    );
  });

  it("counts the drive home", () => {
    // 11:00 to 12:00 local, plus a 45 minute drive home, ends 12:45: clear.
    const morning = { starts_at: "2026-12-12T16:00:00Z", ends_at: "2026-12-12T17:00:00Z" };
    expect(napConflict(morning, nap, 45, TZ)).toBe(false);
    // Same event 75 minutes away runs into 1 PM.
    expect(napConflict(morning, nap, 75, TZ)).toBe(true);
  });

  it("counts the drive there", () => {
    // 3:30 PM start with a 45 minute drive means leaving at 2:45, during the nap.
    expect(napConflict({ starts_at: "2026-12-12T20:30:00Z", ends_at: null }, nap, 45, TZ)).toBe(
      true,
    );
    expect(napConflict({ starts_at: "2026-12-12T20:30:00Z", ends_at: null }, nap, 15, TZ)).toBe(
      false,
    );
  });

  it("ignores date only events and kids without a nap", () => {
    expect(napConflict({ starts_at: "2026-12-12", ends_at: null }, nap, 10, TZ)).toBe(false);
    expect(napConflict({ starts_at: "2026-12-12T18:00:00Z", ends_at: null }, null, 10, TZ)).toBe(
      false,
    );
  });
});

describe("worth the drive", () => {
  it("raises the bar with distance", () => {
    expect(requiredScore(5, 60)).toBe(45);
    expect(requiredScore(15, 60)).toBe(45);
    expect(requiredScore(30, 60)).toBe(60);
    expect(requiredScore(45, 60)).toBe(80);
    expect(requiredScore(60, 60)).toBe(92);
    expect(requiredScore(52, 60)).toBeGreaterThan(80);
    expect(requiredScore(61, 60)).toBe(OUT_OF_RANGE);
    expect(requiredScore(61, 120)).toBe(97);
    expect(requiredScore(120, 120)).toBe(99);
    expect(requiredScore(121, 120)).toBe(OUT_OF_RANGE);
    expect(requiredScore(80, 90)).toBeGreaterThan(92);
  });
});

describe("appeal", () => {
  const base = {
    description: null,
    cost_type: null,
    cost_amount_cents: null,
    age_text: null,
    napConflict: false,
  };

  it("rates a free toddler storytime of the right age highly", () => {
    const r = appealScore({
      ...base,
      title: "Toddler Storytime",
      cost_type: "free",
      age_text: "ages 2-3",
      ageFit: "match",
    });
    expect(r.score).toBeGreaterThanOrEqual(90);
    expect(r.reasons).toContain("+10 free");
  });

  it("sinks the wrong age and grown-up events", () => {
    expect(appealScore({ ...base, title: "Teen Gaming", ageFit: "too_old" }).score).toBe(0);
    expect(
      appealScore({ ...base, title: "Wine Tasting Gala", ageFit: "unknown" }).score,
    ).toBeLessThan(30);
  });

  it("takes points off for a nap clash", () => {
    const a = appealScore({ ...base, title: "Puppet Show", ageFit: "unknown" });
    const b = appealScore({ ...base, title: "Puppet Show", ageFit: "unknown", napConflict: true });
    expect(a.score - b.score).toBe(40);
  });

  it("spots closures", () => {
    expect(isClosure("Christmas - Library Closed")).toBe(true);
    expect(isClosure("Museum Closed for Christmas Eve")).toBe(true);
    expect(isClosure("Movie with closed captioning")).toBe(false);
    expect(isClosure("Closing Night Party")).toBe(false);
  });
});

function cand(
  over: Partial<DedupCandidate> & Pick<DedupCandidate, "id" | "source_id" | "title">,
): DedupCandidate {
  return {
    starts_at: "2026-12-09T15:30:00.000Z",
    venue_name: null,
    town: null,
    extraction_method: "feed",
    filled: 3,
    ...over,
  };
}

describe("dedup", () => {
  const museum = cand({
    id: 1,
    source_id: "museum",
    title: "Wellness Wednesday: Toddler & Me – Dance and Movement",
    venue_name: "Mid-Hudson Discovery Museum",
  });
  const dutchess = cand({
    id: 2,
    source_id: "dutchess",
    title: "Wellness Wednesday at the Mid-Hudson Discovery Museum: Toddler & Me Dance and Movement",
    venue_name: "Mid-Hudson Discovery Museum",
    extraction_method: "html",
    filled: 5,
  });

  it("drops venue words and date notes from titles", () => {
    expect([...titleTokens("Snow Globe Workshop at the Museum (Dec 26)", ["museum"])]).toEqual([
      "snow",
      "globe",
      "workshop",
    ]);
  });

  it("matches the museum listing re-listed by Dutchess", () => {
    expect(sameEvent(museum, dutchess, TZ)).toBe(true);
    const renamed = cand({
      id: 3,
      source_id: "dutchess",
      title: "Snow Globe Workshop at the Mid-Hudson Discovery Museum",
      venue_name: "Mid-Hudson Discovery Museum",
    });
    const original = cand({
      id: 4,
      source_id: "museum",
      title: "Make Your Own Snow Globe",
      venue_name: "Mid-Hudson Discovery Museum",
    });
    expect(sameEvent(renamed, original, TZ)).toBe(true);
  });

  it("keeps apart different times, same source, other events and closures", () => {
    expect(sameEvent(museum, { ...dutchess, starts_at: "2026-12-09T18:00:00.000Z" }, TZ)).toBe(
      false,
    );
    expect(sameEvent(museum, { ...dutchess, source_id: "museum" }, TZ)).toBe(false);
    expect(sameEvent(museum, { ...dutchess, title: "LEGO Robotics at the Museum" }, TZ)).toBe(
      false,
    );
    const closedA = cand({
      id: 5,
      source_id: "museum",
      title: "Museum Closed for New Year's Day",
      starts_at: "2027-01-01",
    });
    const closedB = cand({
      id: 6,
      source_id: "library",
      title: "New Year's Day - Library Closed",
      starts_at: "2027-01-01",
    });
    expect(sameEvent(closedA, closedB, TZ)).toBe(false);
  });

  it("matches spelling and spacing slips between sources, but not different shows", () => {
    const tourism = cand({
      id: 7,
      source_id: "tourism",
      title: "A Gilded Age Christmas at Staatsburgh",
      starts_at: "2026-12-20",
    });
    const parks = cand({
      id: 8,
      source_id: "nys-parks",
      title: "A Guilded Age Christmass",
      starts_at: "2026-12-20T15:00:00.000Z",
      venue_name: "Staatsburgh State Historic Site",
    });
    expect(sameEvent(tourism, parks, TZ)).toBe(true);
    const libA = cand({
      id: 9,
      source_id: "lib-a",
      title: "Toddler Storytime",
      venue_name: "Starr Library",
    });
    const libB = cand({
      id: 10,
      source_id: "newsletter",
      title: "Toddler Story Time",
      venue_name: "Starr Library",
    });
    expect(sameEvent(libA, libB, TZ)).toBe(true);
    const other = cand({
      id: 11,
      source_id: "newsletter",
      title: "Teen Movie Night",
      venue_name: "Starr Library",
    });
    expect(sameEvent(libA, other, TZ)).toBe(false);
    expect(dice("storytime", "storytime")).toBe(1);
    expect(dice("abc", "xyz")).toBe(0);
  });

  it("prefers the richest copy among scraped listings", () => {
    const thin = cand({
      id: 12,
      source_id: "newsletter",
      title: "Gingerbread Craft",
      extraction_method: "llm",
      filled: 2,
    });
    const rich = cand({
      id: 13,
      source_id: "parks",
      title: "Gingerbread Craft!",
      extraction_method: "html",
      filled: 7,
    });
    const groups = findDuplicates([thin, rich], TZ);
    expect(groups.get(12)).toBe(13);
    expect(groups.get(13)).toBe(13);
  });

  it("shows the feed copy over the scraped one", () => {
    const groups = findDuplicates([dutchess, museum], TZ);
    expect(groups.get(1)).toBe(1);
    expect(groups.get(2)).toBe(1);
  });
});

describe("recurring", () => {
  it("finds series and same-slot repeats", () => {
    const week = (
      id: number,
      day: number,
      title = "Toddler Time",
      series: string | null = null,
    ) => ({
      id,
      source_id: "lib",
      title,
      starts_at: `2026-12-${String(day).padStart(2, "0")}T15:30:00.000Z`,
      series_key: series,
    });
    const regulars = findRegulars(
      [
        week(1, 2),
        week(2, 9),
        week(3, 16),
        week(4, 10, "Gingerbread Night"),
        week(5, 11, "Gingerbread Night"),
        week(6, 1, "Book Club", "event-7"),
        week(7, 8, "Book Club", "event-7"),
        week(8, 20, "Book Club (moved)", "event-7"),
      ],
      TZ,
    );
    expect([...regulars].sort()).toEqual([1, 2, 3, 6, 7, 8]);
  });
});

describe("ranking", () => {
  let db: Db;
  const settings = settingsSchema.parse({ home: { label: "Home", lat: 41.7847, lng: -73.9332 } });
  const kid = { name: "Test", birthdate: "2023-06-15", nap: null };

  function ev(key: string, over: Partial<EventInput>): EventInput {
    return {
      ...blankEvent({
        source_event_key: key,
        title: key,
        starts_at: "2026-12-12T15:00:00.000Z",
        extraction_method: "feed",
      }),
      ...over,
    };
  }

  beforeEach(() => {
    db = openDb(":memory:");
    syncSourcesTable(db, [makeSource({ id: "lib", adapter: "ics" })], "2026-12-09T00:00:00Z");
    const near = { lat: 41.79, lng: -73.93 };
    const far = { lat: 42.25, lng: -73.79 }; // about 33 miles: a 60+ minute estimate
    const mid = { lat: 41.5, lng: -73.97 }; // about 20 miles
    upsertEvents(
      db,
      "lib",
      [
        ev("Toddler Storytime", {
          ...near,
          age_min_months: 24,
          age_max_months: 47,
          age_text: "ages 2-3",
          cost_type: "free",
        }),
        ev("Teen Gaming", { ...near, age_min_months: 156, age_max_months: 227, age_text: "teens" }),
        ev("Library Closed", { ...near, starts_at: "2026-12-12" }),
        ev("Cancelled Craft", { ...near, status: "cancelled" }),
        ev("Far Family Concert", { ...far }),
        ev("Mid Kids Music Festival", {
          ...mid,
          cost_type: "free",
          age_min_months: 0,
          age_max_months: 143,
          age_text: "ages 0-11",
        }),
        ev("Mid Lecture", { ...mid }),
        ev("Next Month", { ...near, starts_at: "2027-01-20T15:00:00.000Z" }),
      ],
      "2026-12-09T00:00:00Z",
    );
  });

  it("ranks for the kid's age and the drive", () => {
    const ranked = rankUpcoming(db, settings, {
      today: "2026-12-09",
      days: 14,
      kid,
      ageMonths: null,
      home: { lat: 41.7847, lng: -73.9332 },
    });
    const titles = ranked.map((r) => r.event.title);
    expect(titles).not.toContain("Library Closed");
    expect(titles).not.toContain("Cancelled Craft");
    expect(titles).not.toContain("Next Month");
    const recommended = ranked.filter((r) => r.recommended).map((r) => r.event.title);
    expect(recommended[0]).toBe("Toddler Storytime");
    expect(recommended).toContain("Mid Kids Music Festival");
    expect(recommended).not.toContain("Teen Gaming");
    expect(recommended).not.toContain("Far Family Concert");
    expect(recommended).not.toContain("Mid Lecture");
    const festival = ranked.find((r) => r.event.title === "Mid Kids Music Festival");
    expect(festival?.worthTheDrive).toBe(true);
    expect(festival?.driveMinutes).toBeGreaterThanOrEqual(30);
  });

  it("hides the weaker copy of a duplicate", () => {
    syncSourcesTable(
      db,
      [makeSource({ id: "lib", adapter: "ics" }), makeSource({ id: "dut", adapter: "dutchess" })],
      "2026-12-09T00:00:00Z",
    );
    upsertEvents(
      db,
      "dut",
      [{ ...ev("Toddler Storytime at the Library", {}), extraction_method: "html" }],
      "2026-12-09T00:00:00Z",
    );
    expect(dedupeUpcoming(db, "2026-12-09", TZ)).toBe(2);
    const ranked = rankUpcoming(db, settings, {
      today: "2026-12-09",
      days: 14,
      kid,
      ageMonths: 40,
      home: null,
    });
    expect(ranked.filter((r) => r.event.title.startsWith("Toddler Storytime"))).toHaveLength(1);
  });
});
