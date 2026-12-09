import { googleCalendarUrl, toIcs } from "../calendar/ics.ts";
import type { Kid, Settings } from "../config/schema.ts";
import type { Db } from "../db/index.ts";
import type { LatLng } from "../geo/distance.ts";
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
  reasons: string[];
  /** First 220 characters; the full text comes with the full card. */
  summary: string | null;
}

export interface FullCard extends Card {
  description: string | null;
  address: string | null;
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

/** A grace period after the first import, so one slow first sync still counts as the import. */
const FIRST_IMPORT_GRACE_MS = 12 * 60 * 60 * 1000;

function toCard(r: RankedEvent, now: Date, imports: Map<string, number>): Card {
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
  return live
    .filter((r) => q.all || r.recommended || r.event.going === 1)
    .map((r) => toCard(r, now, imports));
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
  const base: Card = ranked
    ? toCard(ranked, now, imports)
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
      );
  return {
    ...base,
    description: row.description,
    address: row.address,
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
