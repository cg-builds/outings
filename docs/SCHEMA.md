# Schema

SQLite, one file at `%LOCALAPPDATA%\Outings\outings.db`. Migrations are plain SQL files in
`src/db/migrations/`, applied in order and tracked with `PRAGMA user_version`.

## Rules for every field

- **Null means the source didn't say.** Never fill a field with a guess. A default venue from
  `sources.yaml` is allowed because the user configured it for that source.
- **Raw text sits next to parsed values.** `cost_text` and `age_text` keep the words the source
  used. Parsed columns (`cost_type`, `cost_amount_cents`, `age_min_months`, `age_max_months`) can
  be recomputed from them later without refetching.
- **One row per occurrence.** A weekly storytime is many rows that share a `series_key`.
- **Times.** `starts_at` and `ends_at` are ISO 8601 in UTC (`2026-12-09T15:30:00.000Z`) when the
  source gives a time, or a plain date (`2026-12-24`) when it gives only a day. `timezone` is the
  source's zone (`America/New_York`) when known.
- **Nothing is deleted when it disappears from a feed.** `last_seen` stops moving; the UI (M3)
  hides stale rows.

Column names `starts_at` / `ends_at` are used instead of `start` / `end` because `END` is an SQL
keyword.

## events

| Column                                            | Type              | Meaning                                                                           |
| ------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------- |
| `id`                                              | integer           | row id                                                                            |
| `source_id`                                       | text              | `sources.id`                                                                      |
| `source_event_key`                                | text              | unique per source: feed UID plus occurrence start, TEC event id, or Dutchess slug |
| `series_key`                                      | text              | links occurrences of one repeating event (iCal UID, Dutchess event id)            |
| `dedup_group_id`                                  | integer           | same real world event across sources (filled in M2)                               |
| `title`                                           | text              | as the source wrote it, HTML entities decoded                                     |
| `description`                                     | text              | plain text, HTML stripped                                                         |
| `image_url`                                       | text              |                                                                                   |
| `categories`                                      | text (JSON array) | as the source gave them                                                           |
| `starts_at`, `ends_at`                            | text              | see Times above                                                                   |
| `all_day`                                         | 0 / 1 / null      | null when the source gave only a date and no all day flag                         |
| `timezone`                                        | text              |                                                                                   |
| `recurrence_rule`                                 | text              | raw RRULE if any                                                                  |
| `status`                                          | text              | `scheduled` or `cancelled`                                                        |
| `venue_name`, `address`, `town`                   | text              | from the source, else the source's default venue                                  |
| `lat`, `lng`                                      | real              | geocoding waits for M2                                                            |
| `cost_type`                                       | text              | `free`, `amount`, `with_admission`, or null                                       |
| `cost_amount_cents`                               | integer           | when `cost_type = amount` and the text has one clear amount                       |
| `cost_text`                                       | text              | raw                                                                               |
| `age_min_months`, `age_max_months`                | integer           | parsed in M2                                                                      |
| `age_text`                                        | text              | raw phrase such as "ages 3 and up", taken word for word from the source           |
| `registration`                                    | text              | `none`, `recommended`, `required`, or null                                        |
| `registration_opens_at`, `registration_url`       | text              |                                                                                   |
| `indoor_outdoor`                                  | text              | `indoor`, `outdoor`, `both`, or null                                              |
| `stroller_ok`, `restrooms`, `caregiver_must_stay` | 0 / 1 / null      |                                                                                   |
| `duration_minutes`                                | integer           | from `ends_at - starts_at` when both have times                                   |
| `source_url`                                      | text              | page a parent can open                                                            |
| `extraction_method`                               | text              | `feed`, `html`, or `llm` (for the M4 eval)                                        |
| `content_hash`                                    | text              | SHA-256 of the normalized event, spots changes                                    |
| `first_seen`, `last_seen`                         | text              | ISO UTC                                                                           |

## sources

Mirror of `sources.yaml`, refreshed every sync: `id`, `name`, `adapter`, `url`, `enabled`,
default venue (`default_venue_name`, `default_address`, `default_town`), `config_json` (the whole
entry), `updated_at`.

## runs and source_runs (the health log)

`runs`: one row per sync. `trigger` is `manual`, `scheduled` or `catch-up`. `status` is `ok`
(every source ok or warning), `partial` (some failed) or `failed` (all failed).

`source_runs`: one row per source per run. `status` is `ok`, `warning` (for example the event
count dropped by more than half versus the last good run, which usually means the site layout
changed) or `failed`. Counts: `events_found`, `events_new`, `events_updated`, `events_gone`
(upcoming events seen before but missing now; their rows are kept), `events_invalid` (failed
validation, not stored). Plus `http_status`, `duration_ms` and a plain language `message`.

## places (geocoding cache)

One row per normalized place query ("2 main street, hyde park, ny"). Filled from OpenStreetMap
Nominatim, at most one request per second, and kept forever. `status` is `ok` (lat / lng set) or
`not_found`; misses are asked again after 30 days. Events copy lat / lng from here during sync and
keep them while their venue, address and town are unchanged.

## dedup_group_id

Set during sync for upcoming events that list the same occurrence in different sources (same day,
starts within 30 minutes, similar title after dropping venue words, or same venue and a looser
title match). It holds the id of the copy to show: feed data over scraped pages, then the copy
with more fields filled. Null for events alone in their group. Closures are never grouped.

## plans (the family's marks)

One row per event the family marked. `going` is 1 for "we're going". Sync never touches it.

## journal ("we went")

One row per outing and kid (unique on `event_id` plus `kid`). `title`, `venue_name` and
`show_key` (the normalized title) are copied from the event, so an entry outlives the listing and
matches next year's listing of the same show. `went_on` is the local date. `rating` is 1 to 5 or
null; `note` is at most 2,000 characters. `photo_file` is a bare name like `12.jpg` in
`%LOCALAPPDATA%\Outings\photos`, written only after the bytes are checked to be JPEG, PNG or WebP.
Ratings feed the score: the same show moves from +12 (loved it) to -20, the same venue from +5 to
-6, and an average of 3 changes nothing.
