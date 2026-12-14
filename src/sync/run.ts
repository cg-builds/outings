import { adapters as defaultAdapters } from "../adapters/index.ts";
import type { Adapter, AdapterContext } from "../adapters/types.ts";
import type { AdapterName, Settings, SourceConfig } from "../config/schema.ts";
import { countGone, syncSourcesTable, upsertEvents } from "../db/events.ts";
import type { Db } from "../db/index.ts";
import { looksKidFriendly } from "../events/kid-filter.ts";
import { type EventInput, eventInputSchema } from "../events/model.ts";
import { cleanEventText } from "../events/text.ts";
import { localDate, windowEndDate } from "../events/time.ts";
import { FetchError, type Fetcher, type GetOptions } from "../fetch/polite.ts";

export type Trigger = "manual" | "scheduled" | "catch-up";
export type SourceStatus = "ok" | "warning" | "failed";

/** A drop below this share of the last good count is flagged. */
const DROP_RATIO = 0.5;
/** Drops are only judged when the last good run found at least this many events. */
const DROP_MIN_PREVIOUS = 4;

export interface SourceReport {
  sourceId: string;
  name: string;
  status: SourceStatus;
  found: number;
  inserted: number;
  updated: number;
  gone: number;
  invalid: number;
  durationMs: number;
  httpStatus: number | null;
  message: string | null;
}

export interface RunReport {
  runId: number;
  status: "ok" | "partial" | "failed";
  sources: SourceReport[];
}

export interface RunSyncOptions {
  db: Db;
  sources: SourceConfig[];
  settings: Settings;
  fetcher: Fetcher;
  trigger: Trigger;
  now?: () => Date;
  adapters?: Record<AdapterName, Adapter>;
  /** Local LLM and secret reader, handed to the adapters that need them. */
  services?: Pick<AdapterContext, "llm" | "secret">;
  onSourceDone?: (report: SourceReport) => void;
}

/** Runs every enabled source on its own, so one failure never stops the others. */
export async function runSync(options: RunSyncOptions): Promise<RunReport> {
  const { db, settings, fetcher, trigger } = options;
  const now = options.now ?? (() => new Date());
  const adapters = options.adapters ?? defaultAdapters;
  const startedAt = now();
  const startedIso = startedAt.toISOString();

  syncSourcesTable(db, options.sources, startedIso);
  const runId = Number(
    db.prepare("INSERT INTO runs (started_at, trigger) VALUES (?, ?)").run(startedIso, trigger)
      .lastInsertRowid,
  );

  const reports: SourceReport[] = [];
  for (const source of options.sources.filter((s) => s.enabled)) {
    const report = await runSource(
      db,
      runId,
      source,
      settings,
      fetcher,
      adapters,
      now,
      options.services ?? {},
    );
    reports.push(report);
    options.onSourceDone?.(report);
  }

  const failed = reports.filter((r) => r.status === "failed").length;
  const status = failed === 0 ? "ok" : failed === reports.length ? "failed" : "partial";
  db.prepare("UPDATE runs SET finished_at = ?, status = ? WHERE id = ?").run(
    now().toISOString(),
    status,
    runId,
  );
  return { runId, status, sources: reports };
}

async function runSource(
  db: Db,
  runId: number,
  source: SourceConfig,
  settings: Settings,
  fetcher: Fetcher,
  adapters: Record<AdapterName, Adapter>,
  now: () => Date,
  services: Pick<AdapterContext, "llm" | "secret">,
): Promise<SourceReport> {
  const started = now();
  const startedIso = started.toISOString();
  const today = localDate(started, settings.timezone);
  const sourceRunId = Number(
    db
      .prepare("INSERT INTO source_runs (run_id, source_id, started_at) VALUES (?, ?, ?)")
      .run(runId, source.id, startedIso).lastInsertRowid,
  );

  const report: SourceReport = {
    sourceId: source.id,
    name: source.name,
    status: "ok",
    found: 0,
    inserted: 0,
    updated: 0,
    gone: 0,
    invalid: 0,
    durationMs: 0,
    httpStatus: null,
    message: null,
  };
  const messages: string[] = [];

  fetcher.drainNotes?.();
  try {
    const adapter = adapters[source.adapter];
    const output = await withTimeout(
      adapter({
        source,
        settings,
        fetcher: sourceFetcher(fetcher, source),
        now: started,
        fromDate: today,
        toDate: windowEndDate(today, settings.months_ahead),
        ...services,
      }),
      source.timeout_seconds * 1000,
      `gave up after ${source.timeout_seconds} seconds (timeout_seconds)`,
    );
    report.httpStatus = output.httpStatus;
    output.notes.push(...(fetcher.drainNotes?.() ?? []));

    const valid: EventInput[] = [];
    let notKidFriendly = 0;
    for (const raw of output.events) {
      const parsed = eventInputSchema.safeParse(raw);
      if (parsed.success) {
        const e = cleanEventText(parsed.data);
        if (source.kid_filter && !looksKidFriendly(e)) {
          notKidFriendly++;
          continue;
        }
        valid.push(
          e.indoor_outdoor === null && source.venue_setting
            ? { ...e, indoor_outdoor: source.venue_setting }
            : e,
        );
      } else report.invalid++;
    }
    report.found = valid.length;
    if (report.invalid > 0) messages.push(`${report.invalid} events failed validation`);
    if (notKidFriendly > 0) messages.push(`left out ${notKidFriendly} events not meant for kids`);
    messages.push(...summarizeNotes(output.notes));

    const counts = upsertEvents(db, source.id, valid, startedIso);
    report.inserted = counts.inserted;
    report.updated = counts.updated;
    report.gone = countGone(db, source.id, startedIso, today);

    const previous = lastGoodCount(db, source.id, sourceRunId);
    if (
      previous !== null &&
      previous >= DROP_MIN_PREVIOUS &&
      report.found < previous * DROP_RATIO
    ) {
      report.status = "warning";
      messages.unshift(
        `event count dropped from ${previous} to ${report.found}; the site layout probably changed`,
      );
    } else if (report.found === 0 && notKidFriendly === 0) {
      report.status = "warning";
      messages.unshift("no events found");
    } else if (output.notes.length > 0 || report.invalid > 0) {
      report.status = "warning";
    }
  } catch (err) {
    fetcher.drainNotes?.();
    report.status = "failed";
    report.httpStatus = err instanceof FetchError ? err.status : report.httpStatus;
    messages.unshift((err as Error).message);
  }

  report.durationMs = now().getTime() - started.getTime();
  report.message = messages.length > 0 ? messages.join("; ") : null;
  db.prepare(
    `UPDATE source_runs SET finished_at = ?, status = ?, http_status = ?, events_found = ?,
       events_new = ?, events_updated = ?, events_gone = ?, events_invalid = ?, duration_ms = ?,
       message = ?
     WHERE id = ?`,
  ).run(
    now().toISOString(),
    report.status,
    report.httpStatus,
    report.found,
    report.inserted,
    report.updated,
    report.gone,
    report.invalid,
    report.durationMs,
    report.message,
    sourceRunId,
  );
  return report;
}

/**
 * The fetcher as one source sees it: refresh_hours serves young cached pages without asking, and
 * robots: owner-approved reads a site whose robots.txt asks bots to stay away (the family's call).
 */
export function sourceFetcher(fetcher: Fetcher, source: SourceConfig): Fetcher {
  const maxAgeMs = source.refresh_hours ? source.refresh_hours * 60 * 60 * 1000 : undefined;
  const ignoreRobots = source.robots === "owner-approved";
  if (maxAgeMs === undefined && !ignoreRobots) return fetcher;
  return {
    get(url: string, options: GetOptions = {}) {
      return fetcher.get(url, {
        ...options,
        maxAgeMs: Math.max(options.maxAgeMs ?? 0, maxAgeMs ?? 0) || undefined,
        ignoreRobots: options.ignoreRobots || ignoreRobots,
      });
    },
  };
}

/** Rejects with message when the work takes longer than ms; the work itself is left to finish. */
export function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function lastGoodCount(db: Db, sourceId: string, excludeId: number): number | null {
  const row = db
    .prepare(
      `SELECT events_found FROM source_runs
       WHERE source_id = ? AND id <> ? AND status IN ('ok', 'warning')
         AND COALESCE(message, '') NOT LIKE 'event count dropped%'
         AND COALESCE(message, '') NOT LIKE 'no events found%'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(sourceId, excludeId) as { events_found: number } | undefined;
  return row ? row.events_found : null;
}

/** Collapses repeated adapter notes ("skipped ..." x 5) into one line each. */
function summarizeNotes(notes: string[]): string[] {
  const counts = new Map<string, number>();
  for (const note of notes) counts.set(note, (counts.get(note) ?? 0) + 1);
  return [...counts].map(([note, n]) => (n > 1 ? `${note} (x${n})` : note));
}
