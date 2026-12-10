import type { Db } from "../db/index.ts";
import { localDate } from "../events/time.ts";
import { isClosure } from "./score.ts";
import { dice, jaccard, titleTokens, words } from "./text.ts";

export interface DedupCandidate {
  id: number;
  source_id: string;
  title: string;
  starts_at: string;
  venue_name: string | null;
  town: string | null;
  extraction_method: string;
  /** Count of filled fields, used to pick the best copy. */
  filled: number;
}

/** Starts this close (or the same day for date only events) can be the same event. */
const MAX_START_GAP_MS = 30 * 60 * 1000;
const TITLE_MATCH = 0.5;
const TITLE_MATCH_SAME_VENUE = 0.3;
/** Letter pair similarity of the titles with spaces removed, for spelling and spacing slips. */
const FUZZY_MATCH = 0.85;
const FUZZY_MATCH_SAME_VENUE = 0.7;

function startMs(e: DedupCandidate): number | null {
  return e.starts_at.includes("T") ? Date.parse(e.starts_at) : null;
}

/** True when two listings from different sources describe the same occurrence. */
export function sameEvent(a: DedupCandidate, b: DedupCandidate, timeZone: string): boolean {
  if (a.source_id === b.source_id) return false;
  // "Library Closed" and "Museum Closed" share words but never one outing.
  if (isClosure(a.title) || isClosure(b.title)) return false;
  const aMs = startMs(a);
  const bMs = startMs(b);
  if (aMs !== null && bMs !== null) {
    if (Math.abs(aMs - bMs) > MAX_START_GAP_MS) return false;
  } else {
    const day = (e: DedupCandidate, ms: number | null) =>
      ms === null ? e.starts_at : localDate(new Date(ms), timeZone);
    if (day(a, aMs) !== day(b, bMs)) return false;
  }
  const venueWords = new Set([...words(a.venue_name ?? ""), ...words(b.venue_name ?? "")]);
  const tokensA = titleTokens(a.title, venueWords);
  const tokensB = titleTokens(b.title, venueWords);
  const similarity = jaccard(tokensA, tokensB);
  if (similarity >= TITLE_MATCH) return true;
  const venueA = new Set(words(a.venue_name ?? ""));
  const venueB = new Set(words(b.venue_name ?? ""));
  const sameVenue = venueA.size > 0 && jaccard(venueA, venueB) >= 0.5;
  if (sameVenue && similarity >= TITLE_MATCH_SAME_VENUE) return true;
  const fuzzy = dice([...tokensA].sort().join(""), [...tokensB].sort().join(""));
  const compact = dice([...tokensA].join(""), [...tokensB].join(""));
  const best = Math.max(fuzzy, compact);
  return best >= FUZZY_MATCH || (sameVenue && best >= FUZZY_MATCH_SAME_VENUE);
}

/** Feed data beats scraped pages; then the copy with more fields filled; then the lower id. */
export function better(a: DedupCandidate, b: DedupCandidate): DedupCandidate {
  const rank = (e: DedupCandidate) => (e.extraction_method === "feed" ? 1 : 0);
  if (rank(a) !== rank(b)) return rank(a) > rank(b) ? a : b;
  if (a.filled !== b.filled) return a.filled > b.filled ? a : b;
  return a.id < b.id ? a : b;
}

/**
 * Groups listings of the same occurrence across sources. Returns event id to group id, where the
 * group id is the id of the best copy (the one to show). Events alone in their group are left out.
 */
export function findDuplicates(events: DedupCandidate[], timeZone: string): Map<number, number> {
  const parent = new Map<number, number>();
  const find = (id: number): number => {
    let root = id;
    while (parent.get(root) !== undefined && parent.get(root) !== root)
      root = parent.get(root) as number;
    parent.set(id, root);
    return root;
  };
  for (const e of events) parent.set(e.id, e.id);

  const sorted = [...events].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i] as DedupCandidate;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j] as DedupCandidate;
      // Sorted by start; past the next calendar day nothing later can match.
      const dayGap = Date.parse(b.starts_at.slice(0, 10)) - Date.parse(a.starts_at.slice(0, 10));
      if (dayGap > 24 * 60 * 60 * 1000) break;
      if (sameEvent(a, b, timeZone)) parent.set(find(a.id), find(b.id));
    }
  }

  const groups = new Map<number, DedupCandidate[]>();
  for (const e of events) {
    const root = find(e.id);
    groups.set(root, [...(groups.get(root) ?? []), e]);
  }
  const result = new Map<number, number>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const best = members.reduce(better);
    for (const m of members) result.set(m.id, best.id);
  }
  return result;
}

/** Recomputes dedup_group_id for upcoming events. Returns how many listings were grouped. */
export function dedupeUpcoming(db: Db, today: string, timeZone: string): number {
  const rows = db
    .prepare(
      `SELECT id, source_id, title, starts_at, venue_name, town, extraction_method,
        (description IS NOT NULL) + (cost_text IS NOT NULL) + (age_text IS NOT NULL)
          + (address IS NOT NULL) + (ends_at IS NOT NULL) + (image_url IS NOT NULL)
          + (venue_name IS NOT NULL) + (age_min_months IS NOT NULL) + (registration IS NOT NULL)
          + (source_url IS NOT NULL) + (lat IS NOT NULL) AS filled
       FROM events WHERE COALESCE(ends_at, starts_at) >= ?`,
    )
    .all(today) as DedupCandidate[];
  const groups = findDuplicates(rows, timeZone);
  const set = db.prepare("UPDATE events SET dedup_group_id = ? WHERE id = ?");
  db.transaction(() => {
    for (const r of rows) set.run(groups.get(r.id) ?? null, r.id);
  })();
  return groups.size;
}
