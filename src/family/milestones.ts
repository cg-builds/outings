import type { Kid } from "../config/schema.ts";
import type { Db } from "../db/index.ts";
import { ageInMonths } from "../scoring/score.ts";
import { normalizedTitle } from "../scoring/text.ts";

/**
 * Ages the kid will reach soon that open up listings in the database: "at 4, 12 more shows
 * start taking her". Counts only events whose source states a minimum age.
 */
export interface Milestone {
  ageMonths: number;
  /** The day the kid reaches it; null when only a fixed age is known. */
  date: string | null;
  /** Distinct shows that start at this age, best known first. */
  shows: string[];
  count: number;
}

function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  // Clamp to the month's last day (a Jan 31 birthday reaches a month in Feb on the 28th or 29th).
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

export function upcomingMilestones(
  db: Db,
  options: { kid: Kid | null; ageMonths: number | null; today: string; withinMonths?: number },
): Milestone[] {
  const within = options.withinMonths ?? 12;
  const birthdate = options.kid?.birthdate ?? null;
  const age = options.ageMonths ?? (birthdate ? ageInMonths(birthdate, options.today) : null);
  if (age === null) return [];
  const rows = db
    .prepare(
      `SELECT title, age_min_months FROM events
       WHERE age_min_months > ? AND age_min_months <= ? AND status != 'cancelled'
       ORDER BY starts_at`,
    )
    .all(age, age + within) as { title: string; age_min_months: number }[];
  const byAge = new Map<number, Map<string, string>>();
  for (const r of rows) {
    const shows = byAge.get(r.age_min_months) ?? new Map<string, string>();
    const key = normalizedTitle(r.title);
    if (!shows.has(key)) shows.set(key, r.title);
    byAge.set(r.age_min_months, shows);
  }
  return [...byAge]
    .sort(([a], [b]) => a - b)
    .map(([ageMonths, shows]) => ({
      ageMonths,
      date: birthdate ? addMonths(birthdate, ageMonths) : null,
      shows: [...shows.values()].slice(0, 3),
      count: shows.size,
    }));
}

/** "4", "2½", "18 months": how parents say an age. */
export function ageLabel(months: number): string {
  if (months < 24) return `${months} months`;
  const years = Math.floor(months / 12);
  const rest = months % 12;
  if (rest === 0) return String(years);
  if (rest === 6) return `${years}½`;
  return `${years} and ${rest} months`;
}
