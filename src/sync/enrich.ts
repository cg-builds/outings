import type { Settings } from "../config/schema.ts";
import type { Db } from "../db/index.ts";
import { localDate } from "../events/time.ts";
import type { Fetcher } from "../fetch/polite.ts";
import { Geocoder, geocodeEvents } from "../geo/geocode.ts";
import { dedupeUpcoming } from "../scoring/dedup.ts";

export interface EnrichReport {
  grouped: number;
  located: number;
  unknown: number;
  lookups: number;
  /** Set when geocoding failed; events stay without distances until the next run. */
  geocodeError: string | null;
}

/**
 * After the sources run: group cross-source duplicates, then fill in coordinates. Geocoding is
 * optional and its failure never fails the sync.
 */
export async function enrichUpcoming(
  db: Db,
  settings: Settings,
  fetcher: Fetcher,
  now: () => Date = () => new Date(),
): Promise<EnrichReport> {
  const today = localDate(now(), settings.timezone);
  const grouped = dedupeUpcoming(db, today, settings.timezone);
  const report: EnrichReport = { grouped, located: 0, unknown: 0, lookups: 0, geocodeError: null };
  if (!settings.geocoding.enabled) return report;
  const geocoder = new Geocoder(db, fetcher, settings, now);
  try {
    const geo = await geocodeEvents(geocoder, db, today);
    Object.assign(report, geo);
  } catch (err) {
    report.lookups = geocoder.lookups;
    report.geocodeError = (err as Error).message;
  }
  return report;
}
