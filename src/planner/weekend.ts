import type { Settings } from "../config/schema.ts";
import { estimateDriveMinutes, type LatLng } from "../geo/distance.ts";
import type { RankedEvent } from "../scoring/rank.ts";
import { ASSUMED_DURATION_MIN } from "../scoring/score.ts";
import type { DayOutlook } from "../weather/nws.ts";

/**
 * Weekend planner: for each weekend day, the best one or two outings that fit together, with the
 * drive between them, when to leave, and any clash with nap, meals or rain. It only arranges
 * events the ranking already recommends; it never makes up an event or a time.
 */

export type Setting = "indoor" | "outdoor" | "both" | null;

/** What the source says, else what the listing's own words say, else unknown. */
export function settingOf(e: {
  indoor_outdoor: string | null;
  title: string;
  description: string | null;
}): Setting {
  if (
    e.indoor_outdoor === "indoor" ||
    e.indoor_outdoor === "outdoor" ||
    e.indoor_outdoor === "both"
  ) {
    return e.indoor_outdoor;
  }
  const text = `${e.title} ${e.description ?? ""}`;
  const out = /\b(outdoors?|outside|hayride|trail|hike)\b/i.test(text);
  const ind = /\bindoors?\b/i.test(text);
  if (out && ind) return "both";
  if (out) return "outdoor";
  if (ind) return "indoor";
  return null;
}

/** Next Saturday and Sunday on or after today (today counts when it is a weekend day). */
export function weekendDates(today: string): string[] {
  const d = new Date(`${today}T12:00:00Z`);
  const dow = d.getUTCDay();
  const add = (n: number) => new Date(d.getTime() + n * 86_400_000).toISOString().slice(0, 10);
  if (dow === 6) return [today, add(1)];
  if (dow === 0) return [today];
  return [add(6 - dow), add(7 - dow)];
}

function minutesOfDay(iso: string, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

function hhmmToMinutes(t: string): number {
  const [h, m] = t.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export function clock(minutes: number): string {
  const m = ((minutes % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

export interface PlanStop {
  ranked: RankedEvent;
  /** Minutes after midnight, local; null for all-day or date-only listings. */
  start: number | null;
  end: number | null;
  /** True when the end is assumed (the source gave none). */
  endAssumed: boolean;
  /** Drive from the previous stop (home for the first), or null when a place is unknown. */
  driveFromPrevious: number | null;
  leaveBy: number | null;
  setting: Setting;
  warnings: string[];
}

export interface PlanDay {
  date: string;
  weather: DayOutlook | null;
  stops: PlanStop[];
  /** On a wet day: indoor picks for the same day that aren't already in the plan. */
  rainPlan: RankedEvent[];
  /** All-day or open-hours listings that fit any time. */
  anyTime: RankedEvent[];
}

export interface PlanOptions {
  home: LatLng | null;
  timeZone: string;
  drive: Settings["drive"];
  /** Meal windows to keep free, "HH:MM" local. Unset means no meal check. */
  meals: { name: string; start: string; end: string }[];
  /** Nap of the kid the plan is for, already folded into each event's napConflict. */
  maxStops?: number;
}

function placeOf(r: RankedEvent): LatLng | null {
  return r.event.lat !== null && r.event.lng !== null
    ? { lat: r.event.lat, lng: r.event.lng }
    : null;
}

function driveBetween(a: LatLng | null, b: LatLng | null, drive: Settings["drive"]): number | null {
  return a && b ? estimateDriveMinutes(a, b, drive) : null;
}

export function planDay(
  date: string,
  ranked: RankedEvent[],
  weather: DayOutlook | null,
  options: PlanOptions,
): PlanDay {
  const tz = options.timeZone;
  const maxStops = options.maxStops ?? 2;
  const today = ranked.filter((r) => r.date === date && r.recommended);
  const timed = today.filter((r) => r.event.all_day !== 1 && r.event.starts_at.includes("T"));
  const anyTime = today.filter((r) => !timed.includes(r)).slice(0, 4);
  const wet = weather?.wet ?? false;

  const window = (r: RankedEvent) => {
    const start = minutesOfDay(r.event.starts_at, tz);
    const endIso =
      r.event.ends_at && r.event.ends_at.slice(0, 10) === r.event.starts_at.slice(0, 10)
        ? r.event.ends_at
        : null;
    const end = endIso ? minutesOfDay(endIso, tz) : start + ASSUMED_DURATION_MIN;
    return { start, end: end > start ? end : start + ASSUMED_DURATION_MIN, endAssumed: !endIso };
  };

  // Best first; on a wet day an outdoor listing drops behind the dry ones.
  const order = [...timed].sort((a, b) => {
    const pa = wet && settingOf(a.event) === "outdoor" ? 1 : 0;
    const pb = wet && settingOf(b.event) === "outdoor" ? 1 : 0;
    return pa - pb || b.score - b.required - (a.score - a.required);
  });

  const chosen: RankedEvent[] = [];
  for (const r of order) {
    if (chosen.length >= maxStops) break;
    const w = window(r);
    const fits = chosen.every((c) => {
      const cw = window(c);
      const [first, second, fw, sw] = cw.start <= w.start ? [c, r, cw, w] : [r, c, w, cw];
      const gap = driveBetween(placeOf(first), placeOf(second), options.drive) ?? 0;
      return fw.end + gap <= sw.start;
    });
    if (fits) chosen.push(r);
  }
  chosen.sort((a, b) => window(a).start - window(b).start);

  const stops: PlanStop[] = [];
  let previous: LatLng | null = options.home;
  for (const r of chosen) {
    const w = window(r);
    const here = placeOf(r);
    const drive = driveBetween(previous, here, options.drive);
    const setting = settingOf(r.event);
    const warnings: string[] = [];
    if (r.napConflict) warnings.push("Trip overlaps nap time");
    for (const meal of options.meals) {
      const ms = hhmmToMinutes(meal.start);
      const me = hhmmToMinutes(meal.end);
      const tripStart = w.start - (drive ?? 0);
      const tripEnd = w.end + (r.driveMinutes ?? 0);
      if (tripStart < me && tripEnd > ms)
        warnings.push(`Runs through ${meal.name} (${meal.start} to ${meal.end}); pack food`);
    }
    if (wet && setting !== "indoor") {
      warnings.push(
        setting === "outdoor"
          ? `Outdoors and NWS says ${weather?.forecast.toLowerCase()}`
          : `NWS says ${weather?.forecast.toLowerCase()}; the listing doesn't say if it's indoors`,
      );
    }
    if (w.endAssumed) warnings.push("End time not given; planned as one hour");
    stops.push({
      ranked: r,
      start: w.start,
      end: w.end,
      endAssumed: w.endAssumed,
      driveFromPrevious: drive,
      leaveBy: drive === null ? null : w.start - drive - 10,
      setting,
      warnings,
    });
    previous = here ?? previous;
  }

  const rainPlan = wet
    ? today.filter((r) => !chosen.includes(r) && settingOf(r.event) === "indoor").slice(0, 3)
    : [];
  return { date, weather, stops, rainPlan, anyTime };
}

export function planWeekend(
  today: string,
  ranked: RankedEvent[],
  outlook: DayOutlook[],
  options: PlanOptions,
): PlanDay[] {
  return weekendDates(today).map((date) =>
    planDay(date, ranked, outlook.find((d) => d.date === date) ?? null, options),
  );
}
