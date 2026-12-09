import { z } from "zod";
import type { Fetcher } from "../fetch/polite.ts";

/**
 * Forecasts from the US National Weather Service (api.weather.gov): free, no key, asks only for
 * a named user agent. Two calls: /points/lat,lng gives the forecast URL for that grid, which gives
 * twelve-hour periods for about seven days. Outside the US there is no forecast, and we say so.
 */

const pointsSchema = z.object({
  properties: z.object({ forecast: z.url() }),
});

const forecastSchema = z.object({
  properties: z.object({
    periods: z.array(
      z.object({
        name: z.string(),
        startTime: z.string(),
        endTime: z.string(),
        isDaytime: z.boolean(),
        temperature: z.number().nullable(),
        temperatureUnit: z.string().nullable().optional(),
        shortForecast: z.string(),
        probabilityOfPrecipitation: z
          .object({ value: z.number().nullable() })
          .nullable()
          .optional(),
      }),
    ),
  }),
});

export interface DayOutlook {
  /** Local date of the daytime period, "2026-12-12". */
  date: string;
  /** NWS wording, e.g. "Chance Rain Showers". */
  forecast: string;
  /** Daytime chance of rain or snow, 0 to 100, or null when NWS gives none. */
  precipChance: number | null;
  high: number | null;
  unit: string | null;
  /** True when NWS says 50% or more, or names rain, snow, sleet or storms. */
  wet: boolean;
}

const WET_WORDS = /\b(rain|showers|snow|sleet|freezing|thunderstorms?|storms?|drizzle|flurries)\b/i;
const SLIGHT = /\bslight chance\b/i;

export function isWet(forecast: string, chance: number | null): boolean {
  if (chance !== null && chance >= 50) return true;
  if (chance !== null && chance < 30) return false;
  return WET_WORDS.test(forecast) && !SLIGHT.test(forecast);
}

/** Daytime periods only, one per local date (the date is read from the period's own offset). */
export function readForecast(body: string): DayOutlook[] {
  const parsed = forecastSchema.parse(JSON.parse(body));
  const days: DayOutlook[] = [];
  for (const p of parsed.properties.periods) {
    if (!p.isDaytime) continue;
    const date = p.startTime.slice(0, 10);
    if (days.some((d) => d.date === date)) continue;
    const chance = p.probabilityOfPrecipitation?.value ?? null;
    days.push({
      date,
      forecast: p.shortForecast,
      precipChance: chance,
      high: p.temperature,
      unit: p.temperatureUnit ?? null,
      wet: isWet(p.shortForecast, chance),
    });
  }
  return days;
}

export class WeatherError extends Error {
  override name = "WeatherError";
}

const BASE = "https://api.weather.gov";

/** Seven-day daytime outlook for a point. Points are cached a month, forecasts an hour. */
export async function fetchOutlook(
  fetcher: Fetcher,
  lat: number,
  lng: number,
): Promise<DayOutlook[]> {
  const point = `${BASE}/points/${lat.toFixed(4)},${lng.toFixed(4)}`;
  let forecastUrl: string;
  try {
    const res = await fetcher.get(point, {
      accept: "application/geo+json",
      publicApi: true,
      maxAgeMs: 30 * 86_400_000,
    });
    forecastUrl = pointsSchema.parse(JSON.parse(res.body)).properties.forecast;
  } catch (err) {
    throw new WeatherError(`No NWS forecast for this place (US only): ${(err as Error).message}`);
  }
  const res = await fetcher.get(forecastUrl, {
    accept: "application/geo+json",
    publicApi: true,
    maxAgeMs: 3_600_000,
  });
  return readForecast(res.body);
}
