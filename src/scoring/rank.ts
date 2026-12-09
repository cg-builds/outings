import type { Kid, Settings } from "../config/schema.ts";
import type { Db } from "../db/index.ts";
import { journalAdjustment, journalSignals } from "../family/journal.ts";
import { estimateDriveMinutes, type LatLng } from "../geo/distance.ts";
import { findRegulars } from "./recurring.ts";
import {
  type AgeFit,
  ageFit,
  ageInMonths,
  appealScore,
  eventDate,
  isClosure,
  napConflict,
  requiredScore,
  UNKNOWN_DISTANCE_REQUIRED,
} from "./score.ts";

export interface EventRow {
  id: number;
  source_id: string;
  source_name: string;
  title: string;
  description: string | null;
  source_url: string | null;
  starts_at: string;
  ends_at: string | null;
  status: string;
  venue_name: string | null;
  address: string | null;
  town: string | null;
  lat: number | null;
  lng: number | null;
  cost_type: string | null;
  cost_amount_cents: number | null;
  cost_text: string | null;
  age_min_months: number | null;
  age_max_months: number | null;
  age_text: string | null;
  series_key: string | null;
  registration: string | null;
  registration_opens_at: string | null;
  registration_url: string | null;
  image_url: string | null;
  first_seen: string;
  all_day: number | null;
  /** "indoor", "outdoor" or "both" when the source says; null otherwise. */
  indoor_outdoor: string | null;
  /** 1 when the family marked it "we're going". */
  going: number;
}

export interface RankedEvent {
  event: EventRow;
  date: string;
  driveMinutes: number | null;
  ageFit: AgeFit;
  napConflict: boolean;
  score: number;
  required: number;
  /** Passes the drive threshold and isn't the wrong age. */
  recommended: boolean;
  /** Shown for drives of 30 minutes or more that still make the cut. */
  worthTheDrive: boolean;
  regular: boolean;
  reasons: string[];
}

export interface RankOptions {
  today: string;
  days: number;
  /** Age in months on each event's date comes from the kid's birthdate, or this fixed age. */
  kid: Kid | null;
  ageMonths: number | null;
  home: LatLng | null;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Every upcoming event in the window with its score for the kid, best first. Hidden: cancelled
 * events, closures, and the weaker copies of cross-source duplicates.
 */
export function rankUpcoming(db: Db, settings: Settings, options: RankOptions): RankedEvent[] {
  const tz = settings.timezone;
  const end = addDays(options.today, options.days);
  const rows = db
    .prepare(
      `SELECT e.id, e.source_id, s.name AS source_name, e.title, e.description, e.source_url,
        e.starts_at, e.ends_at, e.status, e.venue_name, e.address, e.town, e.lat, e.lng,
        e.cost_type, e.cost_amount_cents, e.cost_text, e.age_min_months, e.age_max_months,
        e.age_text, e.series_key, e.registration, e.registration_opens_at, e.registration_url,
        e.image_url, e.first_seen, e.all_day, e.indoor_outdoor, COALESCE(p.going, 0) AS going
       FROM events e JOIN sources s ON s.id = e.source_id
       LEFT JOIN plans p ON p.event_id = e.id
       WHERE COALESCE(e.ends_at, e.starts_at) >= ? AND e.starts_at < ?
         AND (e.dedup_group_id IS NULL OR e.dedup_group_id = e.id)`,
    )
    .all(options.today, end) as EventRow[];

  const regulars = findRegulars(rows, tz);
  const journal = journalSignals(db);
  const ranked: RankedEvent[] = [];
  for (const event of rows) {
    if (event.status === "cancelled" || isClosure(event.title)) continue;
    const date = eventDate(event.starts_at, tz);
    // A run that began earlier (a show or exhibit) is judged as of today.
    const alreadyRunning = date < options.today;
    const shownDate = alreadyRunning ? options.today : date;
    const age =
      options.ageMonths ??
      (options.kid?.birthdate ? ageInMonths(options.kid.birthdate, shownDate) : null);
    const fit = age === null ? "unknown" : ageFit(age, event.age_min_months, event.age_max_months);
    const drive =
      options.home && event.lat !== null && event.lng !== null
        ? estimateDriveMinutes(options.home, { lat: event.lat, lng: event.lng }, settings.drive)
        : null;
    const nap = napConflict(event, options.kid?.nap ?? null, drive, tz);
    const appeal = appealScore({
      title: event.title,
      description: event.description,
      cost_type: event.cost_type,
      cost_amount_cents: event.cost_amount_cents,
      age_text: event.age_text,
      ageFit: fit,
      napConflict: nap,
    });
    // What the family said after going to the same show or place before.
    const past = journalAdjustment(event, journal);
    const score = past ? Math.max(0, Math.min(100, appeal.score + past.points)) : appeal.score;
    const reasons = past
      ? [...appeal.reasons, `${past.points > 0 ? "+" : ""}${past.points} ${past.reason}`]
      : appeal.reasons;
    const required =
      drive === null ? UNKNOWN_DISTANCE_REQUIRED : requiredScore(drive, settings.drive.max_minutes);
    const wrongAge = fit === "too_young" || fit === "too_old";
    const recommended = !wrongAge && score >= required;
    ranked.push({
      event,
      date: shownDate,
      driveMinutes: drive,
      ageFit: fit,
      napConflict: nap,
      score,
      required,
      recommended,
      worthTheDrive: recommended && drive !== null && drive >= 30,
      regular: regulars.has(event.id),
      reasons,
    });
  }
  // Recommended first, then by how far above the bar, then soonest.
  return ranked.sort(
    (a, b) =>
      Number(b.recommended) - Number(a.recommended) ||
      b.score - b.required - (a.score - a.required) ||
      a.event.starts_at.localeCompare(b.event.starts_at),
  );
}
