import type { Kid, Settings } from "../config/schema.ts";
import type { Db } from "../db/index.ts";
import { localDate } from "../events/time.ts";
import type { Fetcher } from "../fetch/polite.ts";
import type { LatLng } from "../geo/distance.ts";
import { type RankedEvent, rankUpcoming } from "../scoring/rank.ts";
import { ageInMonths } from "../scoring/score.ts";
import { type DayOutlook, fetchOutlook } from "../weather/nws.ts";
import { type RadarItem, registrationRadar } from "./radar.ts";
import { type PlanDay, planWeekend } from "./weekend.ts";

export interface Week {
  today: string;
  kid: Kid | null;
  plan: PlanDay[];
  radar: RadarItem[];
  picks: RankedEvent[];
  outlook: DayOutlook[];
  /** Why there's no weather, when there isn't. */
  weatherNote: string | null;
}

export interface WeekOptions {
  db: Db;
  settings: Settings;
  fetcher: Fetcher | null;
  home: LatLng | null;
  now: Date;
  kid?: Kid | null;
}

export async function buildWeek(options: WeekOptions): Promise<Week> {
  const { db, settings, home, now } = options;
  const today = localDate(now, settings.timezone);
  const kid = options.kid === undefined ? (settings.kids[0] ?? null) : options.kid;
  const ranked = rankUpcoming(db, settings, {
    today,
    days: 16,
    kid,
    ageMonths: kid?.birthdate ? ageInMonths(kid.birthdate, today) : null,
    home,
  });
  let outlook: DayOutlook[] = [];
  let weatherNote: string | null = null;
  if (!home) weatherNote = "No home location, so no forecast.";
  else if (!options.fetcher) weatherNote = "Forecast not loaded.";
  else {
    try {
      outlook = await fetchOutlook(options.fetcher, home.lat, home.lng);
    } catch (err) {
      weatherNote = (err as Error).message;
    }
  }
  const plan = planWeekend(today, ranked, outlook, {
    home,
    timeZone: settings.timezone,
    drive: settings.drive,
    meals: settings.meals,
  });
  const twoWeeks = new Date(Date.parse(`${today}T12:00:00Z`) + 14 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const picks = ranked.filter((r) => r.recommended && r.date <= twoWeeks).slice(0, 8);
  return { today, kid, plan, radar: registrationRadar(ranked, today), picks, outlook, weatherNote };
}
