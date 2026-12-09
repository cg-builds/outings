import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settingsSchema } from "../src/config/schema.ts";
import { syncSourcesTable, upsertEvents } from "../src/db/events.ts";
import { type Db, openDb } from "../src/db/index.ts";
import { blankEvent, type EventInput } from "../src/events/model.ts";
import {
  awaitingJournal,
  deleteEntry,
  JournalError,
  journalAdjustment,
  journalSignals,
  listJournal,
  readPhoto,
  saveEntry,
  savePhoto,
} from "../src/family/journal.ts";
import { ageLabel, upcomingMilestones } from "../src/family/milestones.ts";
import { annualStaples } from "../src/family/staples.ts";
import { rankUpcoming } from "../src/scoring/rank.ts";
import { makeSource } from "./helpers.ts";

const TZ = "America/New_York";
const NOW = new Date("2026-12-09T15:00:00Z");

function ev(key: string, over: Partial<EventInput> = {}): EventInput {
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

let db: Db;

function load(events: EventInput[]): void {
  syncSourcesTable(db, [makeSource({ id: "lib", adapter: "ics" })], "2026-12-01T00:00:00Z");
  upsertEvents(db, "lib", events, "2026-12-01T00:00:00Z");
}

const idOf = (title: string): number =>
  (db.prepare("SELECT id FROM events WHERE title = ?").get(title) as { id: number }).id;

beforeEach(() => {
  db = openDb(":memory:");
});

describe("we went journal", () => {
  it("saves one entry per event and kid, and updates it", () => {
    load([ev("Puppet Show", { venue_name: "Library" })]);
    const id = idOf("Puppet Show");
    const first = saveEntry(db, { eventId: id, kid: null, rating: 4, note: " fun " }, TZ, NOW);
    expect(first).toMatchObject({
      title: "Puppet Show",
      wentOn: "2026-12-12",
      rating: 4,
      note: "fun",
    });
    const again = saveEntry(db, { eventId: id, kid: null, rating: 5, note: null }, TZ, NOW);
    expect(again.id).toBe(first.id);
    expect(listJournal(db)).toHaveLength(1);
    expect(listJournal(db)[0]?.rating).toBe(5);
    saveEntry(db, { eventId: id, kid: "Sam", rating: 2, note: null }, TZ, NOW);
    expect(listJournal(db)).toHaveLength(2);
    expect(deleteEntry(db, first.id)).toBe(true);
    expect(listJournal(db)).toHaveLength(1);
  });

  it("refuses bad ratings, long notes and unknown events", () => {
    load([ev("Puppet Show")]);
    const id = idOf("Puppet Show");
    expect(() => saveEntry(db, { eventId: id, kid: null, rating: 6, note: null }, TZ, NOW)).toThrow(
      JournalError,
    );
    expect(() =>
      saveEntry(db, { eventId: id, kid: null, rating: 2.5, note: null }, TZ, NOW),
    ).toThrow(JournalError);
    expect(() =>
      saveEntry(db, { eventId: id, kid: null, rating: null, note: "x".repeat(2001) }, TZ, NOW),
    ).toThrow(JournalError);
    expect(() =>
      saveEntry(db, { eventId: 999, kid: null, rating: 3, note: null }, TZ, NOW),
    ).toThrow(JournalError);
  });

  it("keeps the entry when sync later drops the listing's details", () => {
    load([ev("Puppet Show", { venue_name: "Library" })]);
    saveEntry(db, { eventId: idOf("Puppet Show"), kid: null, rating: 5, note: null }, TZ, NOW);
    load([ev("Puppet Show", { venue_name: null, title: "Puppet Show (moved)" })]);
    expect(listJournal(db)[0]).toMatchObject({ title: "Puppet Show", venue: "Library" });
  });

  it("feeds ratings into the score of the same show, and gently the same venue", () => {
    load([
      ev("Puppet Show", { venue_name: "Library", starts_at: "2026-11-01T15:00:00.000Z" }),
      ev("Puppet Show next", { title: "Puppet Show", venue_name: "Library" }),
      ev("Story Hour", { venue_name: "Library" }),
      ev("Loud Concert", { venue_name: "Arena", starts_at: "2026-11-02T15:00:00.000Z" }),
      ev("Loud Concert next", { title: "Loud Concert", venue_name: "Arena" }),
    ]);
    const pastId = (
      db
        .prepare("SELECT id FROM events WHERE title = 'Puppet Show' ORDER BY starts_at LIMIT 1")
        .get() as { id: number }
    ).id;
    saveEntry(db, { eventId: pastId, kid: null, rating: 5, note: null }, TZ, NOW);
    const concertId = (
      db
        .prepare("SELECT id FROM events WHERE title = 'Loud Concert' ORDER BY starts_at LIMIT 1")
        .get() as { id: number }
    ).id;
    saveEntry(db, { eventId: concertId, kid: null, rating: 1, note: null }, TZ, NOW);
    const signals = journalSignals(db);
    expect(journalAdjustment({ title: "PUPPET SHOW!", venue_name: null }, signals)).toEqual({
      points: 12,
      reason: "you loved it last time",
    });
    expect(journalAdjustment({ title: "Story Hour", venue_name: "library" }, signals)?.points).toBe(
      5,
    );
    expect(journalAdjustment({ title: "Loud Concert", venue_name: "Arena" }, signals)?.points).toBe(
      -20,
    );
    expect(journalAdjustment({ title: "Other", venue_name: "Elsewhere" }, signals)).toBeNull();

    const settings = settingsSchema.parse({ home: { label: "Home", lat: 41.78, lng: -73.93 } });
    const ranked = rankUpcoming(db, settings, {
      today: "2026-12-09",
      days: 14,
      kid: null,
      ageMonths: 36,
      home: { lat: 41.78, lng: -73.93 },
    });
    const puppet = ranked.find((r) => r.event.title === "Puppet Show");
    expect(puppet?.reasons).toContain("+12 you loved it last time");
  });

  it("stores photos by their real type and refuses anything else", () => {
    load([ev("Puppet Show")]);
    const entry = saveEntry(
      db,
      { eventId: idOf("Puppet Show"), kid: null, rating: null, note: null },
      TZ,
      NOW,
    );
    const dir = mkdtempSync(join(tmpdir(), "outings-photos-"));
    try {
      const png = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(16),
      ]);
      savePhoto(db, entry.id, png, dir);
      expect(readPhoto(db, entry.id, dir)).toMatchObject({ type: "image/png" });
      expect(listJournal(db)[0]?.hasPhoto).toBe(true);
      expect(() => savePhoto(db, entry.id, Buffer.from("<svg onload=alert(1)>"), dir)).toThrow(
        "JPEG, PNG or WebP",
      );
      expect(() => savePhoto(db, entry.id, Buffer.alloc(0), dir)).toThrow("empty");
      expect(() => savePhoto(db, 999, png, dir)).toThrow("No journal entry");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks about past outings marked going that have no entry", () => {
    load([
      ev("Went Last Week", { starts_at: "2026-12-05T15:00:00.000Z" }),
      ev("Not Going", { starts_at: "2026-12-05T16:00:00.000Z" }),
      ev("Going Saturday", {}),
    ]);
    for (const t of ["Went Last Week", "Going Saturday"])
      db.prepare("INSERT INTO plans (event_id, going, updated_at) VALUES (?, 1, ?)").run(
        idOf(t),
        NOW.toISOString(),
      );
    expect(awaitingJournal(db, "2026-12-09", TZ).map((r) => r.title)).toEqual(["Went Last Week"]);
    saveEntry(db, { eventId: idOf("Went Last Week"), kid: null, rating: 4, note: null }, TZ, NOW);
    expect(awaitingJournal(db, "2026-12-09", TZ)).toEqual([]);
  });
});

describe("age milestones", () => {
  it("groups shows by the age they start at, with the date the kid gets there", () => {
    load([
      ev("Pre-K Art", { age_min_months: 48 }),
      ev("Pre-K Art again", { title: "Pre-K Art", age_min_months: 48 }),
      ev("Lego Club", { age_min_months: 48 }),
      ev("Big Kid Coding", { age_min_months: 84 }),
      ev("Toddler Time", { age_min_months: 24 }),
    ]);
    const kid = { name: "Sam", birthdate: "2023-03-20", nap: null };
    const ms = upcomingMilestones(db, { kid, ageMonths: null, today: "2026-12-09" });
    expect(ms).toEqual([
      { ageMonths: 48, date: "2027-03-20", shows: ["Pre-K Art", "Lego Club"], count: 2 },
    ]);
    expect(
      upcomingMilestones(db, {
        kid: null,
        ageMonths: 36,
        today: "2026-12-09",
        withinMonths: 60,
      }).map((m) => [m.ageMonths, m.date]),
    ).toEqual([
      [48, null],
      [84, null],
    ]);
    expect(upcomingMilestones(db, { kid: null, ageMonths: null, today: "2026-12-09" })).toEqual([]);
  });

  it.each([
    [18, "18 months"],
    [48, "4"],
    [54, "4½"],
    [52, "4 and 4 months"],
  ])("labels %i months as %s", (m, label) => {
    expect(ageLabel(m)).toBe(label);
  });
});

describe("annual staples", () => {
  it("finds last year's shows around now that aren't listed yet", () => {
    load([
      ev("Santa Visit 2025", {
        title: "Santa Visit",
        starts_at: "2025-12-13T15:00:00.000Z",
        venue_name: "Farm",
      }),
      ev("Santa Visit 2024", { title: "Santa Visit", starts_at: "2024-12-14T15:00:00.000Z" }),
      ev("Tree Lighting 2025", { title: "Tree Lighting", starts_at: "2025-12-06T23:00:00.000Z" }),
      ev("Ice Show 2025", { title: "Ice Show", starts_at: "2026-01-10T18:00:00.000Z" }),
      ev("Summer Fair 2025", { title: "Summer Fair", starts_at: "2025-07-10T15:00:00.000Z" }),
      ev("Gingerbread 2025", { title: "Gingerbread", starts_at: "2025-12-20T15:00:00.000Z" }),
      ev("Gingerbread 2026", { title: "Gingerbread", starts_at: "2026-12-19T15:00:00.000Z" }),
    ]);
    const staples = annualStaples(db, { today: "2026-12-09", timeZone: TZ });
    expect(staples.map((s) => [s.title, s.lastDate, s.years])).toEqual([
      ["Santa Visit", "2025-12-13", 2],
      ["Ice Show", "2026-01-10", 1],
    ]);
    expect(staples[0]?.venue).toBe("Farm");
  });
});
