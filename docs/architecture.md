# Architecture

How Outings is put together, as the code stands. Every statement points at the file that does it.

## Components

| Component           | Files                                                          | What it does                                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI                 | `src/cli.ts`                                                   | Every command (`sync`, `catch-up`, `sources`, `list`, `serve`, `schedule`, `plan`, `digest`, `export-ics`, `demo`, `pack`, `extract`, `eval`) and the shared log in `%LOCALAPPDATA%\Outings\logs\outings.log`. |
| Paths               | `src/paths.ts`                                                 | Data and config folders, overridable with `OUTINGS_DATA_DIR` and `OUTINGS_CONFIG_DIR`.                                                                                                                         |
| Config              | `src/config/load.ts`, `schema.ts`, `setup.ts`, `packs.ts`      | Loads and validates the YAML with Zod, copies the examples on first run, writes setup answers and imported packs in place.                                                                                     |
| Database            | `src/db/index.ts`, `events.ts`, `migrations/*.sql`             | Opens SQLite (WAL, foreign keys), applies numbered SQL migrations tracked in `PRAGMA user_version`, upserts events.                                                                                            |
| Polite fetch        | `src/fetch/polite.ts`, `robots.ts`                             | One HTTP client for every source: user agent `OutingsBot/0.1`, robots.txt, a minimum gap per host (`request_interval_ms`, default 1000), ETag and Last-Modified, responses cached on disk.                     |
| Adapters            | `src/adapters/*.ts`                                            | `ics` (any iCal feed), `tec-rest` (The Events Calendar REST API), `dutchess` (Destination Dutchess), `llm-page` (pages without a feed), `newsletter` (IMAP mailbox). Registered in `src/adapters/index.ts`.    |
| Event text          | `src/events/*.ts`                                              | Event model and Zod schema, HTML to text with entity decoding, cost, age and time parsing.                                                                                                                     |
| Local model         | `src/llm/ollama.ts`, `extract.ts`, `evalset.ts`, `evaluate.ts` | Ollama client with a JSON schema for answers, the grounding check, flyer transcription, and the eval harness.                                                                                                  |
| Mail                | `src/mail/imap.ts`, `mime.ts`, `smtp.ts`, `secrets.ts`         | IMAP reader and SMTP sender over `node:tls`, MIME parsing, DPAPI secrets.                                                                                                                                      |
| Sync                | `src/sync/run.ts`, `enrich.ts`, `health.ts`, `lock.ts`         | Runs sources one by one with health rows, then dedup and geocoding; catch-up timing; a lock file so two syncs never overlap.                                                                                   |
| Geo                 | `src/geo/distance.ts`, `geocode.ts`                            | Straight line distance times a road factor; Nominatim lookups cached in the `places` table.                                                                                                                    |
| Scoring             | `src/scoring/*.ts`                                             | Age fit, nap conflict, appeal score with reasons, drive threshold, cross-source dedup, recurring "regulars", ranking.                                                                                          |
| Family              | `src/family/journal.ts`, `milestones.ts`, `staples.ts`         | "We went" journal and its score adjustment, ages coming up, last year's annual events.                                                                                                                         |
| Planner and weather | `src/planner/*.ts`, `src/weather/nws.ts`                       | Weekend stops with leave-by times, meal and nap warnings, rain plan, booking radar; NWS forecast.                                                                                                              |
| Sharing             | `src/digest/*.ts`, `src/calendar/ics.ts`, `src/demo/build.ts`  | Weekly email, `.ics` files and Google Calendar links, the self-contained demo page.                                                                                                                            |
| Web                 | `src/web/server.ts`, `api.ts`, `fonts.ts`, `public/`           | `node:http` server on 127.0.0.1 and the vanilla JavaScript board.                                                                                                                                              |
| Scheduler           | `src/schedule/windows.ts`                                      | Registers the `\Outings\Outings sync` task through PowerShell.                                                                                                                                                 |
| Installer           | `tools/build-installer.ps1`, `installer/*.ps1`                 | Builds a portable zip and an IExpress setup file; per-user install and uninstall scripts.                                                                                                                      |

## Data model

Seven tables, created by `src/db/migrations/001` to `004`. Field rules are in
[SCHEMA.md](SCHEMA.md).

| Table                 | Written by | Holds                                                                                                             |
| --------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `sources`             | sync       | the sources from `sources.yaml`, by id                                                                            |
| `events`              | sync       | one row per source event: parsed fields beside raw text, `first_seen`, `last_seen`, `dedup_group_id`, coordinates |
| `runs`, `source_runs` | sync       | the health log: one row per sync and per source in it                                                             |
| `places`              | geocoder   | Nominatim results by normalized query, kept forever (misses retried after 30 days)                                |
| `plans`               | web app    | "we're going" marks                                                                                               |
| `journal`             | web app    | ratings, notes and photo file names; copies title, venue and normalized title                                     |

Files written outside the database: the HTTP cache (`http-cache/`), logs, journal photos
(`photos/<id>.<ext>`) and `digest-preview.html` under the data folder; `settings.yaml`,
`sources.yaml`, their `.bak` copies and `secrets.json` under the config folder.

## Entry points

**`sync`** (`src/cli.ts` `sync`): load config, take `sync.lock`, build a `PoliteFetcher`, call
`runSync` (`src/sync/run.ts`). For each enabled source: call its adapter for today through
`months_ahead` months, validate each event with `eventInputSchema`, apply the source's
`venue_setting` when the event gives none, upsert, count events gone, and compare with the last
good run (a drop below half of at least 4 events is a warning). Then `enrichUpcoming` groups
duplicates and geocodes venues. Errors in one source are recorded and the loop goes on.

**`catch-up`**: the scheduled task's command. Syncs only when the last good run is older than
`catch_up_hours` (default 20), then sends the weekly email if it is enabled and due.

**`serve`** (`src/web/server.ts`): resolves home (settings coordinates, or geocodes the label) and
listens on 127.0.0.1:4517. Routes:

| Method   | Path                                                | Purpose                                                          |
| -------- | --------------------------------------------------- | ---------------------------------------------------------------- |
| GET      | `/`, `/app.js`, `/app.css`, icons, `/fonts/*.woff2` | the page and its assets                                          |
| GET      | `/api/meta`                                         | kids, home, drive limit, last sync                               |
| GET      | `/api/events`                                       | ranked cards (`days`, `kid`, `all`)                              |
| GET      | `/api/events/:id`                                   | one full card with reasons and calendar links                    |
| GET      | `/api/events/:id/calendar.ics`                      | one event as a calendar file                                     |
| PUT      | `/api/events/:id/going`                             | mark or unmark "we're going" (JSON)                              |
| PUT      | `/api/events/:id/journal`                           | save a rating and note (JSON)                                    |
| GET      | `/api/now`                                          | what starts in the next three hours                              |
| GET      | `/api/week`                                         | weekend plan, rain plan, booking radar, family places            |
| GET      | `/api/calendar.ics`                                 | all picks or only "going" in one file                            |
| GET      | `/api/family`                                       | journal, "did you go?" prompts, ages coming up, staples, places  |
| DELETE   | `/api/journal/:id`                                  | remove a journal entry                                           |
| GET, PUT | `/api/journal/:id/photo`                            | read or upload a journal photo                                   |
| GET, PUT | `/api/setup`                                        | read or save the setup wizard answers (JSON)                     |
| GET, PUT | `/api/pack`                                         | download the family's pack, or preview and import one (`?dry=1`) |

**`schedule install | remove | status`**: runs PowerShell through `-EncodedCommand`. The task has a
daily trigger and a logon trigger, "start when available", and runs
`conhost.exe --headless node cli.ts catch-up` so no window appears.

**`digest --preview | --send`**, **`plan`**, **`list`**, **`export-ics`**: the same ranking, printed
or written to a file. `--send` uses the SMTP client with the saved `smtp:digest` secret.

**`demo`**: geocodes the town given with `--town` (never the home setting), ranks for a sample kid
whose birthday is three years before today, inlines the CSS, JavaScript, icons and fonts, and adds a
`fetch` shim that answers the API from a snapshot. Writes `demo/index.html` and refuses to finish if
any external font or root-relative URL is left.

**`pack export | import`**, **`extract`**, **`eval build | run | report`**: source packs, trying the
local model on one page or file, and the model comparison.

## Trust boundaries

| Untrusted input                        | Enters at                              | Checked by                                                                                                                                                                                              |
| -------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Feed, JSON and HTML from event sources | adapters                               | Zod `eventInputSchema` per event in `src/sync/run.ts`; text through `htmlToText` (`src/events/text.ts`); the page sets all event text with `textContent` (`public/app.js`)                              |
| Local model answers                    | `src/llm/extract.ts`                   | the JSON schema sent to Ollama, `extractionSchema`, and `enforceGrounding`, which clears values not found in the source                                                                                 |
| Mail from the newsletter mailbox       | `src/mail/imap.ts`, `mime.ts`          | parsed to text and treated like a page: through the model and the grounding check                                                                                                                       |
| HTTP requests to the local server      | `src/web/server.ts`                    | listens on 127.0.0.1 only; `allowedHost` accepts only `localhost`, `127.0.0.1` and `[::1]` with the port (DNS rebinding); a strict Content-Security-Policy; writes need `application/json`, `image/jpeg | png | webp`or`application/yaml`, which other sites cannot send without a preflight; body limits of 4 KB to 16 KB for JSON, 8 MB for photos, 64 KB for packs |
| Uploaded photos                        | `savePhoto` in `src/family/journal.ts` | type read from the file's first bytes, not the request; the file name is the entry id                                                                                                                   |
| Setup answers                          | `setupSchema` in `src/config/setup.ts` | Zod (email, dates, times, ranges), then the whole new `settings.yaml` is parsed before it replaces the old one                                                                                          |
| Source packs                           | `parsePack` in `src/config/packs.ts`   | Zod, `https://` only, no `newsletter` sources; never overwrites a source with the same id or address                                                                                                    |
| Secrets                                | `src/mail/secrets.ts`                  | DPAPI for the current Windows user; values go to PowerShell on stdin, never on a command line, and are never logged                                                                                     |

## Configuration

`settings.yaml` (every key explained in `config/settings.example.yaml`): months ahead, time zone,
catch-up hours, schedule time, request interval, home, kids (name, birthday, nap), places, meals,
drive (max minutes, road factor, average speed), digest, geocoding, llm (url, model, vision
model). `sources.yaml`: one entry per source with `id`, `name`, `adapter`, `url` and adapter
options. Environment variables are listed in the [README](../README.md#quickstart).

## Decisions

Decisions are recorded as a dated table in a local work log (`docs/STATUS.md`, kept out of the repo).
