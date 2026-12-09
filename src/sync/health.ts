import type { Db } from "../db/index.ts";

export interface SourceHealth {
  id: string;
  name: string;
  enabled: boolean;
  lastStatus: string | null;
  lastRunAt: string | null;
  lastGoodAt: string | null;
  failuresInRow: number;
  lastFound: number | null;
  upcoming: number;
  lastMessage: string | null;
}

/** One row per configured source, for `outings sources`. */
export function sourceHealth(db: Db, today: string): SourceHealth[] {
  const sources = db.prepare("SELECT id, name, enabled FROM sources ORDER BY name").all() as {
    id: string;
    name: string;
    enabled: number;
  }[];
  const recent = db.prepare(
    `SELECT status, started_at, events_found, message FROM source_runs
     WHERE source_id = ? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 50`,
  );
  const lastGood = db.prepare(
    `SELECT MAX(started_at) AS at FROM source_runs WHERE source_id = ? AND status IN ('ok', 'warning')`,
  );
  const upcoming = db.prepare(
    `SELECT COUNT(*) AS n FROM events WHERE source_id = ? AND COALESCE(ends_at, starts_at) >= ?`,
  );

  return sources.map((s) => {
    const runs = recent.all(s.id) as {
      status: string;
      started_at: string;
      events_found: number | null;
      message: string | null;
    }[];
    let failuresInRow = 0;
    for (const r of runs) {
      if (r.status !== "failed") break;
      failuresInRow++;
    }
    const last = runs[0];
    return {
      id: s.id,
      name: s.name,
      enabled: s.enabled === 1,
      lastStatus: last?.status ?? null,
      lastRunAt: last?.started_at ?? null,
      lastGoodAt: (lastGood.get(s.id) as { at: string | null }).at,
      failuresInRow,
      lastFound: last?.events_found ?? null,
      upcoming: (upcoming.get(s.id, today) as { n: number }).n,
      lastMessage: last?.message ?? null,
    };
  });
}

/** Finish time of the last run where at least one source worked, or null. */
export function lastGoodRunAt(db: Db): string | null {
  const row = db
    .prepare(
      `SELECT MAX(finished_at) AS at FROM runs WHERE status IN ('ok', 'partial') AND finished_at IS NOT NULL`,
    )
    .get() as { at: string | null };
  return row.at;
}

/** True when there was never a good run, or the last one is older than maxAgeHours. */
export function isSyncDue(db: Db, now: Date, maxAgeHours: number): boolean {
  const last = lastGoodRunAt(db);
  if (!last) return true;
  return now.getTime() - Date.parse(last) > maxAgeHours * 60 * 60 * 1000;
}
