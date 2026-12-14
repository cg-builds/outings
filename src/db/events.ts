import { createHash } from "node:crypto";
import type { SourceConfig } from "../config/schema.ts";
import type { EventInput } from "../events/model.ts";
import { cleanLine } from "../events/text.ts";
import type { Db } from "./index.ts";

export interface UpsertCounts {
  inserted: number;
  updated: number;
  unchanged: number;
}

/**
 * Decodes HTML entities saved by older versions ("Miss Julie&#039;s"), in place. Runs on every
 * open; rows without "&" are skipped by SQLite, so after the first run it costs one scan.
 */
export function repairEntityText(db: Db): number {
  const columns = ["title", "venue_name", "address", "town", "cost_text"] as const;
  const where = columns.map((c) => `${c} LIKE '%&%;%'`).join(" OR ");
  const rows = db.prepare(`SELECT id, ${columns.join(", ")} FROM events WHERE ${where}`).all() as ({
    id: number;
  } & Record<(typeof columns)[number], string | null>)[];
  const update = db.prepare(
    `UPDATE events SET ${columns.map((c) => `${c} = @${c}`).join(", ")} WHERE id = @id`,
  );
  let changed = 0;
  db.transaction(() => {
    for (const row of rows) {
      const fixed = { ...row };
      for (const c of columns) fixed[c] = cleanLine(row[c]);
      fixed.title = fixed.title ?? row.title;
      if (columns.some((c) => fixed[c] !== row[c])) {
        update.run(fixed);
        changed++;
      }
    }
  })();
  return changed;
}

const boolOrNull = (v: boolean | null) => (v === null ? null : v ? 1 : 0);

export function contentHash(event: EventInput): string {
  return createHash("sha256").update(JSON.stringify(event)).digest("hex");
}

/** Refreshes the sources table from the config. */
export function syncSourcesTable(db: Db, sources: SourceConfig[], nowIso: string): void {
  const stmt = db.prepare(`
    INSERT INTO sources (id, name, adapter, url, enabled, default_venue_name, default_address,
                         default_town, config_json, updated_at)
    VALUES (@id, @name, @adapter, @url, @enabled, @venue, @address, @town, @config, @now)
    ON CONFLICT (id) DO UPDATE SET
      name = excluded.name, adapter = excluded.adapter, url = excluded.url,
      enabled = excluded.enabled, default_venue_name = excluded.default_venue_name,
      default_address = excluded.default_address, default_town = excluded.default_town,
      config_json = excluded.config_json, updated_at = excluded.updated_at`);
  db.transaction(() => {
    for (const s of sources) {
      stmt.run({
        id: s.id,
        name: s.name,
        adapter: s.adapter,
        url: s.url,
        enabled: s.enabled ? 1 : 0,
        venue: s.default_venue?.name ?? null,
        address: s.default_venue?.address ?? null,
        town: s.default_venue?.town ?? null,
        config: JSON.stringify(s),
        now: nowIso,
      });
    }
  })();
}

/**
 * Inserts new events, updates changed ones (by content hash) and bumps last_seen on all of them.
 * Never deletes. Runs in one transaction.
 */
export function upsertEvents(
  db: Db,
  sourceId: string,
  events: EventInput[],
  nowIso: string,
): UpsertCounts {
  const existing = db.prepare(
    "SELECT content_hash FROM events WHERE source_id = ? AND source_event_key = ?",
  );
  const insert = db.prepare(`
    INSERT INTO events (
      source_id, source_event_key, series_key, title, description, image_url, categories,
      starts_at, ends_at, all_day, timezone, recurrence_rule, status,
      venue_name, address, town, lat, lng, cost_type, cost_amount_cents, cost_text,
      age_min_months, age_max_months, age_text, registration, registration_opens_at,
      registration_url, indoor_outdoor, stroller_ok, restrooms, caregiver_must_stay,
      duration_minutes, source_url, extraction_method, content_hash, first_seen, last_seen)
    VALUES (
      @source_id, @source_event_key, @series_key, @title, @description, @image_url, @categories,
      @starts_at, @ends_at, @all_day, @timezone, @recurrence_rule, @status,
      @venue_name, @address, @town, @lat, @lng, @cost_type, @cost_amount_cents, @cost_text,
      @age_min_months, @age_max_months, @age_text, @registration, @registration_opens_at,
      @registration_url, @indoor_outdoor, @stroller_ok, @restrooms, @caregiver_must_stay,
      @duration_minutes, @source_url, @extraction_method, @content_hash, @now, @now)`);
  const update = db.prepare(`
    UPDATE events SET
      series_key = @series_key, title = @title, description = @description,
      image_url = @image_url, categories = @categories, starts_at = @starts_at,
      ends_at = @ends_at, all_day = @all_day, timezone = @timezone,
      recurrence_rule = @recurrence_rule, status = @status, venue_name = @venue_name,
      address = @address, town = @town, lat = CASE WHEN address IS @address AND venue_name IS @venue_name AND town IS @town THEN COALESCE(@lat, lat) ELSE @lat END,
      lng = CASE WHEN address IS @address AND venue_name IS @venue_name AND town IS @town THEN COALESCE(@lng, lng) ELSE @lng END, cost_type = @cost_type,
      cost_amount_cents = @cost_amount_cents, cost_text = @cost_text,
      age_min_months = @age_min_months, age_max_months = @age_max_months, age_text = @age_text,
      registration = @registration, registration_opens_at = @registration_opens_at,
      registration_url = @registration_url, indoor_outdoor = @indoor_outdoor,
      stroller_ok = @stroller_ok, restrooms = @restrooms,
      caregiver_must_stay = @caregiver_must_stay, duration_minutes = @duration_minutes,
      source_url = @source_url, extraction_method = @extraction_method,
      content_hash = @content_hash, last_seen = @now
    WHERE source_id = @source_id AND source_event_key = @source_event_key`);
  const touch = db.prepare(
    "UPDATE events SET last_seen = ? WHERE source_id = ? AND source_event_key = ?",
  );

  const counts: UpsertCounts = { inserted: 0, updated: 0, unchanged: 0 };
  db.transaction(() => {
    for (const e of events) {
      const hash = contentHash(e);
      const row = existing.get(sourceId, e.source_event_key) as
        | { content_hash: string }
        | undefined;
      if (row && row.content_hash === hash) {
        touch.run(nowIso, sourceId, e.source_event_key);
        counts.unchanged++;
        continue;
      }
      const params = {
        ...e,
        source_id: sourceId,
        categories: JSON.stringify(e.categories),
        all_day: boolOrNull(e.all_day),
        stroller_ok: boolOrNull(e.stroller_ok),
        restrooms: boolOrNull(e.restrooms),
        caregiver_must_stay: boolOrNull(e.caregiver_must_stay),
        content_hash: hash,
        now: nowIso,
      };
      if (row) {
        update.run(params);
        counts.updated++;
      } else {
        insert.run(params);
        counts.inserted++;
      }
    }
  })();
  return counts;
}

/**
 * Upcoming events of a source seen before this run but missing from it. Their rows stay; this is
 * only a count for the health log.
 */
export function countGone(db: Db, sourceId: string, runStartIso: string, today: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM events
       WHERE source_id = ? AND last_seen < ? AND COALESCE(ends_at, starts_at) >= ?`,
    )
    .get(sourceId, runStartIso, today) as { n: number };
  return row.n;
}
