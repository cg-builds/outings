import { beforeEach, describe, expect, it } from "vitest";
import type { Adapter } from "../src/adapters/types.ts";
import { type AdapterName, adapterNames, settingsSchema } from "../src/config/schema.ts";
import { repairEntityText } from "../src/db/events.ts";
import { type Db, openDb } from "../src/db/index.ts";
import { blankEvent, type EventInput } from "../src/events/model.ts";
import { isSyncDue, lastGoodRunAt, sourceHealth } from "../src/sync/health.ts";
import { runSync } from "../src/sync/run.ts";
import { FixtureFetcher, makeSource } from "./helpers.ts";

const settings = settingsSchema.parse({});
const fetcher = new FixtureFetcher(() => null);

function ev(key: string, title = `Event ${key}`, day = 20): EventInput {
  return {
    ...blankEvent({
      source_event_key: key,
      title,
      starts_at: `2026-12-${day}T15:00:00.000Z`,
      extraction_method: "feed",
    }),
    cost_text: "Free",
    cost_type: "free",
  };
}

/** A fake adapter whose output each test sets. */
function controllable() {
  const state: { events: unknown[]; fail: string | null } = { events: [], fail: null };
  const adapter: Adapter = async () => {
    if (state.fail) throw new Error(state.fail);
    return { events: state.events, httpStatus: 200, notes: [] };
  };
  return { state, adapter };
}

let db: Db;
let clock: Date;
const now = () => clock;

beforeEach(() => {
  db = openDb(":memory:");
  clock = new Date("2026-12-09T12:00:00.000Z");
});

function adaptersWith(ics: Adapter, tec?: Adapter): Record<AdapterName, Adapter> {
  const never: Adapter = async () => ({ events: [], httpStatus: null, notes: [] });
  const all = Object.fromEntries(adapterNames.map((n) => [n, never])) as Record<
    AdapterName,
    Adapter
  >;
  return { ...all, ics, "tec-rest": tec ?? never };
}

const sourceA = makeSource({ id: "a", name: "Source A", adapter: "ics" });
const sourceB = makeSource({ id: "b", name: "Source B", adapter: "tec-rest" });

function rows(): Record<string, unknown>[] {
  return db.prepare("SELECT * FROM events ORDER BY source_event_key").all() as Record<
    string,
    unknown
  >[];
}

describe("runSync upsert", () => {
  it("running twice changes nothing but last_seen", async () => {
    const a = controllable();
    a.state.events = [ev("1"), ev("2"), ev("3")];
    const opts = { db, sources: [sourceA], settings, fetcher, trigger: "manual" as const, now };

    const first = await runSync({ ...opts, adapters: adaptersWith(a.adapter) });
    expect(first.sources[0]).toMatchObject({ status: "ok", found: 3, inserted: 3, updated: 0 });
    const before = rows().map(({ last_seen: _l, ...rest }) => rest);

    clock = new Date("2026-12-10T12:00:00.000Z");
    const second = await runSync({ ...opts, adapters: adaptersWith(a.adapter) });
    expect(second.sources[0]).toMatchObject({ found: 3, inserted: 0, updated: 0, gone: 0 });
    const after = rows();
    expect(after.map(({ last_seen: _l, ...rest }) => rest)).toEqual(before);
    expect(after.every((r) => r.last_seen === "2026-12-10T12:00:00.000Z")).toBe(true);
  });

  it("updates a changed event and keeps a missing one", async () => {
    const a = controllable();
    const opts = { db, sources: [sourceA], settings, fetcher, trigger: "manual" as const, now };
    a.state.events = [ev("1"), ev("2")];
    await runSync({ ...opts, adapters: adaptersWith(a.adapter) });

    clock = new Date("2026-12-10T12:00:00.000Z");
    a.state.events = [ev("1", "Renamed event")];
    const report = await runSync({ ...opts, adapters: adaptersWith(a.adapter) });
    expect(report.sources[0]).toMatchObject({ found: 1, inserted: 0, updated: 1, gone: 1 });

    const all = rows();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ source_event_key: "1", title: "Renamed event" });
    expect(all[1]).toMatchObject({
      source_event_key: "2",
      first_seen: "2026-12-09T12:00:00.000Z",
      last_seen: "2026-12-09T12:00:00.000Z",
    });
  });

  it("stores nulls as nulls and booleans as 0 or 1", async () => {
    const a = controllable();
    a.state.events = [{ ...ev("1"), all_day: false, stroller_ok: null }];
    await runSync({
      db,
      sources: [sourceA],
      settings,
      fetcher,
      trigger: "manual",
      now,
      adapters: adaptersWith(a.adapter),
    });
    expect(rows()[0]).toMatchObject({
      all_day: 0,
      stroller_ok: null,
      age_text: null,
      categories: "[]",
      cost_type: "free",
    });
  });
});

describe("entities in place text", () => {
  const room = "Miss Julie&#039;s Project Room, Pleasant Valley Library";

  it("decodes venue, address and title before saving", async () => {
    const a = controllable();
    a.state.events = [
      {
        ...ev("1", "Tea &amp;amp; Stories"),
        venue_name: room,
        address: "1584 Main St, Pleasant Valley, NY, 12569",
        town: "Pleasant Valley",
      },
    ];
    await runSync({
      db,
      sources: [sourceA],
      settings,
      fetcher,
      trigger: "manual",
      now,
      adapters: adaptersWith(a.adapter),
    });
    expect(rows()[0]).toMatchObject({
      title: "Tea & Stories",
      venue_name: "Miss Julie's Project Room, Pleasant Valley Library",
    });
  });

  it("repairs rows saved before the fix", async () => {
    const a = controllable();
    a.state.events = [ev("1")];
    await runSync({
      db,
      sources: [sourceA],
      settings,
      fetcher,
      trigger: "manual",
      now,
      adapters: adaptersWith(a.adapter),
    });
    db.prepare("UPDATE events SET venue_name = ?, address = ?").run(room, "1 A &amp; B St");
    expect(repairEntityText(db)).toBe(1);
    expect(rows()[0]).toMatchObject({
      venue_name: "Miss Julie's Project Room, Pleasant Valley Library",
      address: "1 A & B St",
    });
    expect(repairEntityText(db)).toBe(0);
  });
});

describe("runSync health log", () => {
  it("isolates a failing source and records it", async () => {
    const a = controllable();
    const b = controllable();
    a.state.fail = "could not reach https://example.org/feed: timed out";
    b.state.events = [ev("x")];
    const report = await runSync({
      db,
      sources: [sourceA, sourceB],
      settings,
      fetcher,
      trigger: "scheduled",
      now,
      adapters: adaptersWith(a.adapter, b.adapter),
    });
    expect(report.status).toBe("partial");
    expect(report.sources.map((s) => s.status)).toEqual(["failed", "ok"]);

    const logged = db
      .prepare("SELECT source_id, status, message, events_found FROM source_runs ORDER BY id")
      .all();
    expect(logged).toEqual([
      {
        source_id: "a",
        status: "failed",
        message: "could not reach https://example.org/feed: timed out",
        events_found: 0,
      },
      { source_id: "b", status: "ok", message: null, events_found: 1 },
    ]);
    expect(db.prepare("SELECT trigger, status FROM runs").get()).toEqual({
      trigger: "scheduled",
      status: "partial",
    });

    const health = sourceHealth(db, "2026-12-09");
    expect(health.find((h) => h.id === "a")).toMatchObject({ failuresInRow: 1, lastGoodAt: null });
    expect(health.find((h) => h.id === "b")).toMatchObject({ failuresInRow: 0, upcoming: 1 });
  });

  it("flags a sharp drop in event count instead of deleting", async () => {
    const a = controllable();
    const opts = { db, sources: [sourceA], settings, fetcher, trigger: "manual" as const, now };
    a.state.events = Array.from({ length: 10 }, (_, i) => ev(String(i)));
    await runSync({ ...opts, adapters: adaptersWith(a.adapter) });

    a.state.events = [ev("0"), ev("1"), ev("2")];
    const report = await runSync({ ...opts, adapters: adaptersWith(a.adapter) });
    expect(report.sources[0]?.status).toBe("warning");
    expect(report.sources[0]?.message).toMatch(/dropped from 10 to 3/);
    expect(rows()).toHaveLength(10);

    // The flagged run is not the new baseline: 3 again is still a drop from 10.
    const again = await runSync({ ...opts, adapters: adaptersWith(a.adapter) });
    expect(again.sources[0]?.message).toMatch(/dropped from 10 to 3/);
  });

  it("counts and skips events that fail validation", async () => {
    const a = controllable();
    a.state.events = [ev("1"), { ...ev("2"), starts_at: "next tuesday" }];
    const report = await runSync({
      db,
      sources: [sourceA],
      settings,
      fetcher,
      trigger: "manual",
      now,
      adapters: adaptersWith(a.adapter),
    });
    expect(report.sources[0]).toMatchObject({ status: "warning", found: 1, invalid: 1 });
    expect(report.sources[0]?.message).toMatch(/1 events failed validation/);
    expect(rows()).toHaveLength(1);
  });

  it("skips disabled sources", async () => {
    const a = controllable();
    const report = await runSync({
      db,
      sources: [{ ...sourceA, enabled: false }],
      settings,
      fetcher,
      trigger: "manual",
      now,
      adapters: adaptersWith(a.adapter),
    });
    expect(report.sources).toHaveLength(0);
  });
});

describe("catch-up", () => {
  it("is due when there was never a good run", () => {
    expect(isSyncDue(db, clock, 20)).toBe(true);
  });

  it("is not due within the window and due after it", async () => {
    const a = controllable();
    a.state.events = [ev("1")];
    await runSync({
      db,
      sources: [sourceA],
      settings,
      fetcher,
      trigger: "manual",
      now,
      adapters: adaptersWith(a.adapter),
    });
    expect(lastGoodRunAt(db)).toBe("2026-12-09T12:00:00.000Z");
    expect(isSyncDue(db, new Date("2026-12-10T07:59:00.000Z"), 20)).toBe(false);
    expect(isSyncDue(db, new Date("2026-12-10T08:01:00.000Z"), 20)).toBe(true);
  });

  it("does not count a run where every source failed as good", async () => {
    const a = controllable();
    a.state.fail = "boom";
    await runSync({
      db,
      sources: [sourceA],
      settings,
      fetcher,
      trigger: "manual",
      now,
      adapters: adaptersWith(a.adapter),
    });
    expect(lastGoodRunAt(db)).toBeNull();
    expect(isSyncDue(db, clock, 20)).toBe(true);
  });
});
