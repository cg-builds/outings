import { googleCalendarUrl, toIcs } from "../calendar/ics.ts";
import type { Kid, Settings } from "../config/schema.ts";
import type { Db } from "../db/index.ts";
import { awaitingJournal, type JournalEntry, listJournal } from "../family/journal.ts";
import { ageLabel, type Milestone, upcomingMilestones } from "../family/milestones.ts";
import { annualStaples, type Staple } from "../family/staples.ts";
import type { Fetcher } from "../fetch/polite.ts";
import type { LatLng } from "../geo/distance.ts";
import { buildWeek } from "../planner/week.ts";
import { clock } from "../planner/weekend.ts";
import { type EventRow, type RankedEvent, rankUpcoming } from "../scoring/rank.ts";
import { ageInMonths, needsBooking } from "../scoring/score.ts";
import { lastGoodRunAt } from "../sync/health.ts";

/** Listed events this new (first seen within a week) get the yellow "New this week" post-it. */
const NEW_DAYS = 7;
/** "Right now" looks this far ahead. */
const NOW_WINDOW_MS = 3 * 60 * 60 * 1000;

export interface ApiContext {
  db: Db;
  settings: Settings;
  home: LatLng | null;
  now: () => Date;
  /** For the weather forecast in the weekend plan; without it the plan has no weather. */
  fetcher?: Fetcher | null;
  /** Where journal photos are kept; without it photos are refused. */
  photoDir?: string | null;
  /** Where settings.yaml lives, for the setup wizard; without it setup is read-only. */
  configDir?: string | null;
  /** Finds the home again after setup changes it (geocoding); null when it can't. */
  locateHome?: (settings: Settings) => Promise<LatLng | null>;
}

export interface Card {
  id: number;
  title: string;
  startsAt: string;
  endsAt: string | null;
  date: string;
  venue: string | null;
  town: string | null;
  source: string;
  sourceUrl: string | null;
  driveMinutes: number | null;
  score: number;
  required: number;
  recommended: boolean;
  worthTheDrive: boolean;
  regular: boolean;
  napConflict: boolean;
  ageFit: string;
  ageText: string | null;
  costText: string | null;
  free: boolean;
  isNew: boolean;
  needsBooking: boolean;
  registrationOpensAt: string | null;
  registrationUrl: string | null;
  going: boolean;
  /** Other calendars that list the same event (grouped by cross-source dedupe). */
  alsoOn: string[];
  reasons: string[];
  /** First 220 characters; the full text comes with the full card. */
  summary: string | null;
}

export interface FullCard extends Card {
  description: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  imageUrl: string | null;
  googleCalendarUrl: string;
  icsUrl: string;
}

export function localToday(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function pickKid(settings: Settings, name: string | null): Kid | null {
  if (name) return settings.kids.find((k) => k.name.toLowerCase() === name.toLowerCase()) ?? null;
  return settings.kids[0] ?? null;
}

function summarize(text: string | null): string | null {
  if (!text) return null;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 220 ? `${flat.slice(0, 217).replace(/\s+\S*$/, "")}...` : flat;
}

/**
 * When each source's first import happened. Events from that first import aren't "new": they
 * were already on the calendar when the family started using Outings.
 */
function firstImports(db: Db): Map<string, number> {
  const rows = db
    .prepare("SELECT source_id, MIN(first_seen) AS first FROM events GROUP BY source_id")
    .all() as { source_id: string; first: string }[];
  return new Map(rows.map((r) => [r.source_id, Date.parse(r.first)]));
}

/**
 * For each kept copy of a duplicated event, the names of the other sources that list it. Only
 * groups (dedup_group_id) found by dedupe count; the kept copy is the group id itself.
 */
function otherListings(db: Db): Map<number, string[]> {
  const rows = db
    .prepare(
      `SELECT e.dedup_group_id AS g, s.name AS name FROM events e JOIN sources s ON s.id = e.source_id
       JOIN events k ON k.id = e.dedup_group_id
       WHERE e.dedup_group_id IS NOT NULL AND e.id != e.dedup_group_id AND e.source_id != k.source_id
       ORDER BY s.name`,
    )
    .all() as { g: number; name: string }[];
  const out = new Map<number, string[]>();
  for (const r of rows) {
    const list = out.get(r.g) ?? [];
    if (!list.includes(r.name)) list.push(r.name);
    out.set(r.g, list);
  }
  return out;
}

/** A grace period after the first import, so one slow first sync still counts as the import. */
const FIRST_IMPORT_GRACE_MS = 12 * 60 * 60 * 1000;

function toCard(
  r: RankedEvent,
  now: Date,
  imports: Map<string, number>,
  also: Map<number, string[]> = new Map(),
): Card {
  const e = r.event;
  const newSince = Math.max(
    now.getTime() - NEW_DAYS * 24 * 60 * 60 * 1000,
    (imports.get(e.source_id) ?? 0) + FIRST_IMPORT_GRACE_MS,
  );
  return {
    id: e.id,
    title: e.title,
    startsAt: e.starts_at,
    endsAt: e.ends_at,
    date: r.date,
    venue: e.venue_name,
    town: e.town,
    source: e.source_name,
    sourceUrl: e.source_url,
    driveMinutes: r.driveMinutes,
    score: r.score,
    required: r.required,
    recommended: r.recommended,
    worthTheDrive: r.worthTheDrive,
    regular: r.regular,
    napConflict: r.napConflict,
    ageFit: r.ageFit,
    ageText: e.age_text,
    costText: e.cost_text,
    free: e.cost_type === "free",
    isNew: Date.parse(e.first_seen) > newSince,
    needsBooking: needsBooking(e),
    registrationOpensAt: e.registration_opens_at,
    registrationUrl: e.registration_url,
    going: e.going === 1,
    alsoOn: also.get(e.id) ?? [],
    reasons: r.reasons,
    summary: summarize(e.description),
  };
}

export interface ListQuery {
  kid: string | null;
  days: number;
  all: boolean;
}

export function listEvents(ctx: ApiContext, q: ListQuery): Card[] {
  const now = ctx.now();
  const ranked = rankUpcoming(ctx.db, ctx.settings, {
    today: localToday(now, ctx.settings.timezone),
    days: q.days,
    kid: pickKid(ctx.settings, q.kid),
    ageMonths: null,
    home: ctx.home,
  });
  // Events already over today drop off; date only events stay for their day.
  const live = ranked.filter((r) => {
    const e = r.event;
    if (!e.starts_at.includes("T")) return true;
    const end = e.ends_at?.includes("T")
      ? Date.parse(e.ends_at)
      : Date.parse(e.starts_at) + 60 * 60 * 1000;
    return end > now.getTime();
  });
  const imports = firstImports(ctx.db);
  const also = otherListings(ctx.db);
  return live
    .filter((r) => q.all || r.recommended || r.event.going === 1)
    .map((r) => toCard(r, now, imports, also));
}

/**
 * What can we do right now: recommended events starting in the next 3 hours (or already running
 * and not ending within 30 minutes), with no nap clash.
 */
export function rightNow(
  ctx: ApiContext,
  kidName: string | null,
): { napNow: boolean; events: Card[] } {
  const now = ctx.now();
  const t = now.getTime();
  const kid = pickKid(ctx.settings, kidName);
  const cards = listEvents(ctx, { kid: kidName, days: 1, all: false }).filter((c) => {
    if (!c.startsAt.includes("T") || c.napConflict) return false;
    const start = Date.parse(c.startsAt);
    const end = c.endsAt?.includes("T") ? Date.parse(c.endsAt) : start + 60 * 60 * 1000;
    const startsSoon = start >= t && start <= t + NOW_WINDOW_MS;
    const running = start < t && end - t > 30 * 60 * 1000 && end - start <= 12 * 60 * 60 * 1000;
    return startsSoon || running;
  });
  let napNow = false;
  if (kid?.nap) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: ctx.settings.timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const minutes = get("hour") * 60 + get("minute");
    const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
    napNow = minutes >= toMin(kid.nap.start) && minutes < toMin(kid.nap.end);
  }
  return { napNow, events: cards.sort((a, b) => a.startsAt.localeCompare(b.startsAt)) };
}

function eventRow(
  ctx: ApiContext,
  id: number,
): (EventRow & { address: string | null }) | undefined {
  return ctx.db
    .prepare(
      `SELECT e.*, s.name AS source_name, COALESCE(p.going, 0) AS going
       FROM events e JOIN sources s ON s.id = e.source_id
       LEFT JOIN plans p ON p.event_id = e.id WHERE e.id = ?`,
    )
    .get(id) as (EventRow & { address: string | null }) | undefined;
}

/** The full index card. Ranks against a wide window so far-off events still get their reasons. */
export function fullCard(ctx: ApiContext, id: number, kidName: string | null): FullCard | null {
  const row = eventRow(ctx, id);
  if (!row) return null;
  const now = ctx.now();
  const today = localToday(now, ctx.settings.timezone);
  const ranked = rankUpcoming(ctx.db, ctx.settings, {
    today: [row.starts_at.slice(0, 10), today].sort()[0] ?? today,
    days: 400,
    kid: pickKid(ctx.settings, kidName),
    ageMonths: null,
    home: ctx.home,
  }).find((r) => r.event.id === id);
  const imports = firstImports(ctx.db);
  const also = otherListings(ctx.db);
  const base: Card = ranked
    ? toCard(ranked, now, imports, also)
    : toCard(
        {
          event: row,
          date: row.starts_at.slice(0, 10),
          driveMinutes: null,
          ageFit: "unknown",
          napConflict: false,
          score: 0,
          required: 0,
          recommended: false,
          worthTheDrive: false,
          regular: false,
          reasons: [],
        },
        now,
        imports,
        also,
      );
  return {
    ...base,
    description: row.description,
    address: row.address,
    lat: row.lat,
    lng: row.lng,
    imageUrl: row.image_url,
    googleCalendarUrl: googleCalendarUrl(row),
    icsUrl: `/api/events/${id}/calendar.ics`,
  };
}

export function eventIcs(ctx: ApiContext, id: number): { title: string; body: string } | null {
  const row = eventRow(ctx, id);
  if (!row) return null;
  return { title: row.title, body: toIcs([row], ctx.now()) };
}

export function setGoing(ctx: ApiContext, id: number, going: boolean): boolean {
  if (!eventRow(ctx, id)) return false;
  ctx.db
    .prepare(
      `INSERT INTO plans (event_id, going, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (event_id) DO UPDATE SET going = excluded.going, updated_at = excluded.updated_at`,
    )
    .run(id, going ? 1 : 0, ctx.now().toISOString());
  return true;
}

export function meta(ctx: ApiContext) {
  const today = localToday(ctx.now(), ctx.settings.timezone);
  return {
    today,
    timezone: ctx.settings.timezone,
    home: ctx.settings.home.label,
    homeLocated: ctx.home !== null,
    maxDriveMinutes: ctx.settings.drive.max_minutes,
    lastSync: lastGoodRunAt(ctx.db),
    kids: ctx.settings.kids.map((k) => ({
      name: k.name,
      ageMonths: k.birthdate ? ageInMonths(k.birthdate, today) : null,
      nap: k.nap,
    })),
  };
}

export interface WeekStop {
  card: Card;
  start: string | null;
  end: string | null;
  endAssumed: boolean;
  leaveBy: string | null;
  driveFromPrevious: number | null;
  warnings: string[];
}

export interface WeekDay {
  date: string;
  weather: {
    forecast: string;
    precipChance: number | null;
    high: number | null;
    unit: string | null;
    wet: boolean;
  } | null;
  stops: WeekStop[];
  rainPlan: Card[];
  anyTime: Card[];
}

export interface WeekView {
  today: string;
  weatherNote: string | null;
  days: WeekDay[];
  radar: {
    card: Card;
    kind: "opens" | "book now";
    when: string;
    daysLeft: number;
    moreDates: string[];
  }[];
  /** The family's own fallback places from settings, for a quiet or rainy day. */
  places: Settings["places"];
}

/** The weekend plan, rain plan and booking radar, as cards the board already knows how to draw. */
export async function weekView(ctx: ApiContext, kidName: string | null): Promise<WeekView> {
  const now = ctx.now();
  const week = await buildWeek({
    db: ctx.db,
    settings: ctx.settings,
    fetcher: ctx.fetcher ?? null,
    home: ctx.home,
    now,
    kid: pickKid(ctx.settings, kidName),
  });
  const imports = firstImports(ctx.db);
  const also = otherListings(ctx.db);
  const card = (r: RankedEvent) => toCard(r, now, imports, also);
  return {
    today: week.today,
    weatherNote: week.weatherNote,
    days: week.plan.map((d) => ({
      date: d.date,
      weather: d.weather
        ? {
            forecast: d.weather.forecast,
            precipChance: d.weather.precipChance,
            high: d.weather.high,
            unit: d.weather.unit,
            wet: d.weather.wet,
          }
        : null,
      stops: d.stops.map((s) => ({
        card: card(s.ranked),
        start: s.start === null ? null : clock(s.start),
        end: s.end === null ? null : clock(s.end),
        endAssumed: s.endAssumed,
        leaveBy: s.leaveBy === null ? null : clock(s.leaveBy),
        driveFromPrevious: s.driveFromPrevious,
        warnings: s.warnings,
      })),
      rainPlan: d.rainPlan.map(card),
      anyTime: d.anyTime.map(card),
    })),
    radar: week.radar.map((x) => ({
      card: card(x.ranked),
      kind: x.kind,
      when: x.when,
      daysLeft: x.daysLeft,
      moreDates: x.moreDates,
    })),
    places: ctx.settings.places,
  };
}

/**
 * One .ics with many events: the ones marked "we're going", or every recommended pick, over the
 * next `days` days. Calendar apps import it in one step.
 */
export function bulkIcs(
  ctx: ApiContext,
  q: { kid: string | null; days: number; going: boolean },
): { count: number; body: string } {
  const now = ctx.now();
  const ranked = rankUpcoming(ctx.db, ctx.settings, {
    today: localToday(now, ctx.settings.timezone),
    days: q.days,
    kid: pickKid(ctx.settings, q.kid),
    ageMonths: null,
    home: ctx.home,
  });
  const events = ranked
    .filter((r) => (q.going ? r.event.going === 1 : r.recommended))
    .map((r) => r.event);
  return { count: events.length, body: toIcs(events, now) };
}

export interface FamilyView {
  journal: JournalEntry[];
  /** Past outings marked going with no journal entry yet. */
  awaiting: { id: number; title: string; venue: string | null; date: string }[];
  milestones: { kid: string; ages: (Milestone & { label: string })[] }[];
  staples: Staple[];
  places: Settings["places"];
}

/** The family page: journal, ages coming up for each kid, last year's staples, own places. */
export function familyView(ctx: ApiContext): FamilyView {
  const tz = ctx.settings.timezone;
  const today = localToday(ctx.now(), tz);
  return {
    journal: listJournal(ctx.db),
    awaiting: awaitingJournal(ctx.db, today, tz),
    milestones: ctx.settings.kids.map((kid) => ({
      kid: kid.name,
      ages: upcomingMilestones(ctx.db, { kid, ageMonths: null, today }).map((m) => ({
        ...m,
        label: ageLabel(m.ageMonths),
      })),
    })),
    staples: annualStaples(ctx.db, { today, timeZone: tz }),
    places: ctx.settings.places,
  };
}
