import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/index.ts";
import { eventDate } from "../scoring/score.ts";
import { normalizedTitle } from "../scoring/text.ts";

/**
 * "We went": the family's notes on outings. A rating feeds the score of the same show (by its
 * normalized title) and, more gently, of the same venue. Photos stay on this PC.
 */
export interface JournalEntry {
  id: number;
  eventId: number | null;
  title: string;
  venue: string | null;
  wentOn: string;
  kid: string | null;
  rating: number | null;
  note: string | null;
  hasPhoto: boolean;
}

export class JournalError extends Error {
  override name = "JournalError";
}

interface Row {
  id: number;
  event_id: number | null;
  title: string;
  venue_name: string | null;
  went_on: string;
  kid: string | null;
  rating: number | null;
  note: string | null;
  photo_file: string | null;
}

const toEntry = (r: Row): JournalEntry => ({
  id: r.id,
  eventId: r.event_id,
  title: r.title,
  venue: r.venue_name,
  wentOn: r.went_on,
  kid: r.kid,
  rating: r.rating,
  note: r.note,
  hasPhoto: r.photo_file !== null,
});

export const MAX_NOTE = 2000;

/** Adds or updates the entry for one event (and kid). Returns the entry. */
export function saveEntry(
  db: Db,
  input: { eventId: number; kid: string | null; rating: number | null; note: string | null },
  timeZone: string,
  now: Date,
): JournalEntry {
  if (
    input.rating !== null &&
    !(Number.isInteger(input.rating) && input.rating >= 1 && input.rating <= 5)
  )
    throw new JournalError("rating must be a whole number from 1 to 5.");
  const note = input.note?.trim() || null;
  if (note && note.length > MAX_NOTE)
    throw new JournalError(`note must be at most ${MAX_NOTE} characters.`);
  const event = db
    .prepare("SELECT id, title, venue_name, starts_at FROM events WHERE id = ?")
    .get(input.eventId) as
    | { id: number; title: string; venue_name: string | null; starts_at: string }
    | undefined;
  if (!event) throw new JournalError("No event with that id.");
  const stamp = now.toISOString();
  db.prepare(
    `INSERT INTO journal (event_id, title, venue_name, show_key, went_on, kid, rating, note,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (event_id, COALESCE(kid, '')) DO UPDATE SET
       rating = excluded.rating, note = excluded.note, updated_at = excluded.updated_at`,
  ).run(
    event.id,
    event.title,
    event.venue_name,
    normalizedTitle(event.title),
    eventDate(event.starts_at, timeZone),
    input.kid,
    input.rating,
    note,
    stamp,
    stamp,
  );
  const row = db
    .prepare("SELECT * FROM journal WHERE event_id = ? AND COALESCE(kid, '') = COALESCE(?, '')")
    .get(event.id, input.kid) as Row;
  return toEntry(row);
}

export function listJournal(db: Db): JournalEntry[] {
  return (db.prepare("SELECT * FROM journal ORDER BY went_on DESC, id DESC").all() as Row[]).map(
    toEntry,
  );
}

export function deleteEntry(db: Db, id: number): boolean {
  return db.prepare("DELETE FROM journal WHERE id = ?").run(id).changes > 0;
}

const IMAGE_TYPES = [
  {
    ext: "jpg",
    type: "image/jpeg",
    magic: (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    ext: "png",
    type: "image/png",
    magic: (b: Buffer) =>
      b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    ext: "webp",
    type: "image/webp",
    magic: (b: Buffer) =>
      b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP",
  },
];

export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

/**
 * Stores a photo for an entry. The type is read from the file's own bytes, not from what the
 * browser claims, and the file name is the entry id, so nothing outside the photo folder is touched.
 */
export function savePhoto(db: Db, id: number, bytes: Buffer, photoDir: string): void {
  if (bytes.length === 0) throw new JournalError("The photo is empty.");
  if (bytes.length > MAX_PHOTO_BYTES) throw new JournalError("Photos can be at most 8 MB.");
  const kind = IMAGE_TYPES.find((t) => t.magic(bytes));
  if (!kind) throw new JournalError("Photos must be JPEG, PNG or WebP.");
  if (!db.prepare("SELECT 1 FROM journal WHERE id = ?").get(id))
    throw new JournalError("No journal entry with that id.");
  mkdirSync(photoDir, { recursive: true });
  const file = `${id}.${kind.ext}`;
  writeFileSync(join(photoDir, file), bytes);
  db.prepare("UPDATE journal SET photo_file = ? WHERE id = ?").run(file, id);
}

export function readPhoto(
  db: Db,
  id: number,
  photoDir: string,
): { bytes: Buffer; type: string } | null {
  const row = db.prepare("SELECT photo_file FROM journal WHERE id = ?").get(id) as
    | { photo_file: string | null }
    | undefined;
  const file = row?.photo_file;
  if (!file || !/^\d+\.(jpg|png|webp)$/.test(file)) return null;
  const kind = IMAGE_TYPES.find((t) => file.endsWith(`.${t.ext}`));
  try {
    return {
      bytes: readFileSync(join(photoDir, file)),
      type: kind?.type ?? "application/octet-stream",
    };
  } catch {
    return null;
  }
}

export interface JournalSignals {
  byShow: Map<string, number>;
  byVenue: Map<string, number>;
}

function averages(rows: { key: string | null; rating: number }[]): Map<string, number> {
  const sums = new Map<string, { total: number; n: number }>();
  for (const r of rows) {
    if (!r.key) continue;
    const s = sums.get(r.key) ?? { total: 0, n: 0 };
    s.total += r.rating;
    s.n += 1;
    sums.set(r.key, s);
  }
  return new Map([...sums].map(([k, s]) => [k, s.total / s.n]));
}

export function journalSignals(db: Db): JournalSignals {
  const rows = db
    .prepare("SELECT show_key, venue_name, rating FROM journal WHERE rating IS NOT NULL")
    .all() as { show_key: string; venue_name: string | null; rating: number }[];
  return {
    byShow: averages(rows.map((r) => ({ key: r.show_key, rating: r.rating }))),
    byVenue: averages(
      rows.map((r) => ({ key: r.venue_name?.toLowerCase() ?? null, rating: r.rating })),
    ),
  };
}

/**
 * Points from past visits: the same show counts most; the same venue counts a little. Ratings
 * of 3 change nothing. Returns null when there is nothing to say.
 */
export function journalAdjustment(
  event: { title: string; venue_name: string | null },
  signals: JournalSignals,
): { points: number; reason: string } | null {
  const show = signals.byShow.get(normalizedTitle(event.title));
  if (show !== undefined) {
    if (show >= 4.5) return { points: 12, reason: "you loved it last time" };
    if (show >= 3.5) return { points: 6, reason: "you liked it last time" };
    if (show > 2.5) return null;
    if (show > 1.5) return { points: -10, reason: "not a hit last time" };
    return { points: -20, reason: "didn't work out last time" };
  }
  const venue = event.venue_name ? signals.byVenue.get(event.venue_name.toLowerCase()) : undefined;
  if (venue === undefined) return null;
  if (venue >= 4.5) return { points: 5, reason: "a place you love" };
  if (venue >= 3.5) return { points: 3, reason: "a place you like" };
  if (venue <= 2) return { points: -6, reason: "a place that hasn't worked out" };
  return null;
}

/**
 * Outings marked "we're going" in the last 30 days with no journal entry yet: the "did you go?"
 * prompts.
 */
export function awaitingJournal(
  db: Db,
  today: string,
  timeZone: string,
): { id: number; title: string; venue: string | null; date: string }[] {
  const rows = db
    .prepare(
      `SELECT e.id, e.title, e.venue_name, e.starts_at FROM events e
       JOIN plans p ON p.event_id = e.id AND p.going = 1
       LEFT JOIN journal j ON j.event_id = e.id
       WHERE j.id IS NULL AND e.starts_at >= ? ORDER BY e.starts_at DESC`,
    )
    .all(new Date(Date.parse(`${today}T12:00:00Z`) - 31 * 86_400_000).toISOString()) as {
    id: number;
    title: string;
    venue_name: string | null;
    starts_at: string;
  }[];
  return rows
    .map((r) => ({
      id: r.id,
      title: r.title,
      venue: r.venue_name,
      date: eventDate(r.starts_at, timeZone),
    }))
    .filter((r) => r.date < today);
}
