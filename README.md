# Outings

**See it and try the demo:** [cg-builds.com/tools/outings](https://cg-builds.com/tools/outings/)

**MCP server:** a read-only [MCP server](https://github.com/cg-builds/outings-mcp) lets a local model query these events. In its eval, qwen3:4b makes the right first tool call on 82 of 85 scored calls and on 45 of 50 from a held-out set.

Outings reads the public event calendars of local libraries, museums and tourism sites, stores
them in SQLite on the family's own PC, and ranks them for one child by age fit, drive time, nap,
meals and the family's past ratings. It runs with no accounts, API keys or paid services, and
every event detail it shows comes from the source listing or is shown as missing.

## Demo

[![Outings explainer: the board, a full event card, the calendar and the weekend planner](docs/media/outings-explainer-preview.webp)](docs/media/outings-explainer.mp4)

**50-second explainer:** [docs/media/outings-explainer.mp4](docs/media/outings-explainer.mp4) (1920x1080, no
sound, recorded from the demo below).

A read-only snapshot built from real listings (sample kid, drives from the Hyde Park town center)
is at https://claude.ai/artifact/81wZmZvxP2hnANJtN9hkPS.

![The board: pinned index cards for this week's kid friendly events](docs/img/board.png)

## Tech stack

- **Runtime:** Node.js, `engines` `>=22.18` in `package.json`. Node runs the `.ts` files directly
  with type stripping; there is no build step.
- **Languages:** TypeScript (strict, ESM, erasable syntax only), vanilla JavaScript, HTML and CSS
  for the web page, PowerShell for the Windows scheduler, secrets and installer.
- **Frameworks and libraries** (locked versions): better-sqlite3 13.2.0, cheerio 1.2.0, ical.js
  2.2.1, yaml 2.9.1, zod 4.6.7, and @fontsource bowlby-one, caveat and courier-prime 5.3.1
  (self-hosted fonts). The web server is plain `node:http`; mail uses `node:tls` with a small
  IMAP and SMTP client in `src/mail/`.
- **Storage:** one SQLite file in `%LOCALAPPDATA%\Outings\outings.db`, migrations as plain SQL in
  `src/db/migrations/`; an HTTP cache, logs and journal photos in the same folder; YAML config
  and a DPAPI-encrypted `secrets.json` in `%APPDATA%\Outings`.
- **Models and providers:** a local [Ollama](https://ollama.com) server (default
  `http://127.0.0.1:11434`, default model `qwen3.8:27b`) for pages without a feed, newsletters and
  flyer photos. Free public services: OpenStreetMap Nominatim (geocoding) and api.weather.gov
  (forecasts).
- **Testing and tooling:** Vitest 5.1.2 (296 tests passing and 1 skipped, in 21 files, on 2026-12-24), TypeScript 7.0.2
  (`tsc --noEmit`), Biome 2.6.10 (lint and format), `tools/check.mjs` running all three.

## Architecture and data flow

A sync (`npm run sync`, or the daily Windows task running `catch-up`) loads `sources.yaml`, takes a
lock file, and runs each enabled source through its adapter. Adapters fetch through one polite HTTP
client (named user agent, robots.txt, at most one request per second per host, ETag and
Last-Modified with a disk cache) and return normalized events, which are validated with Zod and
upserted. Each source runs on its own with a timeout; the fetcher retries network errors, 429 and
5xx with backoff, honours Crawl-delay and Retry-After, and serves a recent cached copy when a server
stays down. Events missing from a feed keep their row; a source whose count drops by half or to zero
is flagged, not acted on, and `npm run sources` (or the Setup tab) shows each source's last success,
item count and last error. After the sources run, cross-source duplicates are grouped and venues are geocoded.

The board (`npm run serve`, `http://localhost:4517`) ranks upcoming events for the chosen kid on
every request: age fit from the birthday, an estimated drive from home, a nap check, an appeal score
with reasons, and the family's journal ratings. A drive threshold sets the score each event needs.
The same ranking feeds the weekend planner, the weekly email, calendar exports and the demo.

| Step | Component        | Files                                                                            | Input                           | Output                                       |
| ---- | ---------------- | -------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------- |
| 1    | Config           | `src/config/load.ts`, `schema.ts`                                                | `sources.yaml`, `settings.yaml` | validated sources and settings               |
| 2    | Polite fetch     | `src/fetch/polite.ts`, `robots.ts`                                               | URLs                            | response bodies, cached on disk              |
| 3    | Adapters         | `src/adapters/` (14 adapters, see [docs/sources.md](docs/sources.md))            | feeds, JSON, HTML, mail         | normalized events with raw text kept         |
| 4    | Local model      | `src/llm/extract.ts`, `ollama.ts`                                                | page or mail text, flyer image  | events, with ungrounded fields cleared       |
| 5    | Store and health | `src/sync/run.ts`, `src/db/events.ts`                                            | events                          | `events`, `runs`, `source_runs` rows         |
| 6    | Enrich           | `src/sync/enrich.ts`, `src/scoring/dedup.ts`, `src/geo/geocode.ts`               | upcoming events                 | duplicate groups, coordinates                |
| 7    | Rank             | `src/scoring/rank.ts`, `score.ts`, `src/family/journal.ts`                       | events, kid, home, journal      | scored, recommended events with reasons      |
| 8    | Plan             | `src/planner/`, `src/weather/nws.ts`                                             | ranked events, forecast         | weekend days, rain plan, booking radar       |
| 9    | Serve            | `src/web/server.ts`, `api.ts`, `public/`                                         | HTTP requests                   | JSON API and the board page                  |
| 10   | Share            | `src/digest/`, `src/calendar/ics.ts`, `src/demo/build.ts`, `src/config/packs.ts` | ranked events, sources          | email, `.ics` files, demo page, source packs |

**Patterns in the code**

- **Adapter registry:** `src/adapters/index.ts` maps each `adapter` name in `sources.yaml` to a
  function with the same signature, so adding a calendar type means adding one file.
- **Grounding check:** `src/llm/extract.ts` (`enforceGrounding`) clears any field the model returned
  whose words or date are not in the source text.
- **Raw text beside parsed fields:** events keep `cost_text` and `age_text` next to the parsed
  values (`src/db/migrations/001_init.sql`), so parsing can improve without refetching.
- **Per-source isolation:** `src/sync/run.ts` wraps each source in its own try block and records its
  result in `source_runs`, so one failure never stops the others.
- **Keep on a bad day:** rows are never deleted by sync; `last_seen` stops moving and a sharp drop
  in count becomes a warning (`DROP_RATIO = 0.5` in `src/sync/run.ts`).
- **Family data apart from source data:** `plans` and `journal` (`src/db/migrations/003`, `004`)
  are never written by sync, and journal rows copy the title and venue so they outlive a listing.
- **In-place config edits:** `src/config/setup.ts` and `packs.ts` edit YAML through the `yaml`
  document API so comments survive, validate the whole file first, and keep a `.bak` copy.

```mermaid
flowchart LR
  A[sources.yaml] --> B[Adapters]
  B -->|polite fetch| C[(SQLite)]
  L[Ollama] -.->|pages, mail, flyers| B
  C --> D[Dedup and geocode]
  D --> C
  C --> E[Rank for kid]
  J[Journal ratings] --> E
  E --> F[Board and API]
  E --> G[Weekend plan + NWS]
  E --> H[Email, .ics, demo]
```

## Results

| Metric                                           | Result          | Conditions                                                                                                                              | Source                                            |
| ------------------------------------------------ | --------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Fields extracted correctly, qwen3.8:27b          | 95%             | 97 real listings from the sources' cached pages, grounding check on, labels drafted by code and checked by Claude (no human review yet) | `eval/results.md`, raw runs in `eval/runs-*.json` |
| Fields extracted correctly, mistral-small3.2:24b | 94%             | same                                                                                                                                    | same                                              |
| Fields extracted correctly, gpt-oss:20b          | 94%             | same                                                                                                                                    | same                                              |
| Fields extracted correctly, qwen3.5-rea:latest   | 83%             | same                                                                                                                                    | same                                              |
| Empty fields filled in anyway, qwen3.8:27b       | 20% (40 fields) | same; mostly booking, where a "tickets" link reads as "registration required"                                                           | same                                              |
| Median time per listing, qwen3.8:27b             | 1.4 s           | same, on the author's PC                                                                                                                | same                                              |

`npm run eval -- report` recomputes `eval/results.md` from the committed runs. Flyer photos are not
in the set yet.

## Quickstart

**Prerequisites**

- Node.js 22.18 or newer (developed on 24.21.0).
- Windows 11 for the scheduler, DPAPI secrets and installer. Everything else runs on macOS and
  Linux too.
- Optional: Ollama, only for `llm-page` and `newsletter` sources and `npm run extract`:

```powershell
ollama pull qwen3.8:27b
```

**Install, run and test**

```powershell
npm install
npm run sync      # fetch every source in sources.yaml
npm run serve     # http://localhost:4517
npm run check     # typecheck, lint, tests
```

On first run the example configs in `config/` are copied to `%APPDATA%\Outings\`. The **Setup**
tab in the web page fills in home, kids, drive limit, meals and the weekly email. If
`npm install` fails with a node-gyp error, run `npm install --ignore-scripts` (better-sqlite3 ships
prebuilt binaries).

**Windows installer (optional)**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-installer.ps1
```

Builds `dist\Outings-Setup.exe` (IExpress, which ships with Windows) and
`dist\Outings-portable.zip`. The installer is per user, needs no administrator rights, and is not
code signed.

**Environment variables**

All are optional. The app does not read a `.env` file; set them in the shell.

| Variable                | Required | Default                                                       | Purpose                                                                                    |
| ----------------------- | -------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `OUTINGS_DATA_DIR`      | No       | `%LOCALAPPDATA%\Outings` (`$XDG_DATA_HOME/outings` elsewhere) | database, cache, logs, photos (`src/paths.ts`)                                             |
| `OUTINGS_CONFIG_DIR`    | No       | `%APPDATA%\Outings` (`$XDG_CONFIG_HOME/outings` elsewhere)    | `sources.yaml`, `settings.yaml`, `secrets.json` (`src/paths.ts`)                           |
| `OLLAMA_HOST`           | No       | `http://127.0.0.1:11434`                                      | Ollama address when none is passed (`src/llm/ollama.ts`)                                   |
| `OUTINGS_SECRET_<NAME>` | No       | none                                                          | overrides a saved secret, for example `OUTINGS_SECRET_SMTP_DIGEST` (`src/mail/secrets.ts`) |

More commands and a guide for families: [docs/USER-GUIDE.md](docs/USER-GUIDE.md).

## Known limitations

- The scheduled task and the installer are Windows only. Secrets are encrypted with DPAPI only on
  Windows; elsewhere `secrets.json` holds them in plain text.
- Weather comes from api.weather.gov, so the rain plan works only for places in the United States.
- Drive times are straight line distance times a road factor at an average speed, not routing.
- The weekly email and the newsletter reader were built and tested against fixtures and a fake
  SMTP server, not against a live mail account.
- "Around this time last year" stays empty until the database holds a year of history.
- The eval labels have not been reviewed by a person, and the set has no flyer photos.
- The installer build needs a project path without spaces (IExpress rejects a quoted path), and
  the installer is unsigned, so SmartScreen warns about it.

## Further docs

- [docs/architecture.md](docs/architecture.md): components, data model, entry points, trust
  boundaries.
- [docs/USER-GUIDE.md](docs/USER-GUIDE.md): install, setup, sources, packs, privacy.
- [docs/sources.md](docs/sources.md): every source, its adapter and its live status, plus
  newsletters worth subscribing to.
- [docs/SCHEMA.md](docs/SCHEMA.md): every table and field rule.
- [docs/DESIGN.md](docs/DESIGN.md): the bulletin board design brief.
- [docs/MILESTONES.md](docs/MILESTONES.md): the milestone plan.
- [eval/results.md](eval/results.md): the full local model comparison.

## License

[MIT](LICENSE). Fonts (Bowlby One, Courier Prime, Caveat) come from @fontsource under the
SIL Open Font License.
