# Outings

Finds things to do with kids near you. Outings reads the event calendars of local libraries,
museums and tourism sites, keeps them in a small local database, and (from M3) shows them on a
bulletin board style page.

Status: early. M0 (setup) and M1 (data foundation) are in progress. See
[docs/STATUS.md](docs/STATUS.md) and [docs/MILESTONES.md](docs/MILESTONES.md).

## Requirements

- Node 22.18 or newer (Node runs the TypeScript files directly, no build step)
- Windows 11 is the main target. macOS and Linux should work for everything except the scheduler.

## Run it

```powershell
npm install
npm run sync      # fetch every source and fill the database
npm run sources   # health of each source
npm run check     # typecheck, lint, tests
```

If `npm install` fails with a node-gyp or Visual Studio error (npm 10, bundled with Node 22,
tries to compile better-sqlite3 even though it ships prebuilt binaries), run
`npm install --ignore-scripts` instead, or update npm with `npm install -g npm@11`.

On first run Outings copies `config/sources.example.yaml` and `config/settings.example.yaml` to
`%APPDATA%\Outings\`. Edit those copies to add your own sources. The database, HTTP cache and logs
live in `%LOCALAPPDATA%\Outings\`.

## Reading messy listings with a local model

Pages without a feed, newsletters and flyer photos go through a model running on your own PC in
[Ollama](https://ollama.com). The model must answer in a fixed JSON shape, and a check then clears
any field whose words don't appear in the source text, so a model can leave a field out but
can't make one up from nothing. Pick the model in `settings.yaml` under `llm`.

Four local models, each reading 97 real listings from the cached pages of the sources above
(scores with that check applied):

| Model                | Title | Date | Start | End | Venue | Address | Town | Cost | Ages | Booking | All fields | Filled a blank | Median time |
| -------------------- | ----- | ---- | ----- | --- | ----- | ------- | ---- | ---- | ---- | ------- | ---------- | -------------- | ----------- |
| qwen3.8:27b          | 98%   | 100% | 100%  | 98% | 100%  | 100%    | 100% | 78%  | 92%  | 82%     | 95%        | 20%            | 1.4 s       |
| mistral-small3.2:24b | 97%   | 100% | 100%  | 98% | 98%   | 100%    | 100% | 81%  | 89%  | 80%     | 94%        | 19%            | 2.6 s       |
| gpt-oss:20b          | 97%   | 100% | 100%  | 97% | 99%   | 100%    | 100% | 80%  | 89%  | 77%     | 94%        | 22%            | 1.4 s       |
| qwen3.5-rea:latest   | 78%   | 98%  | 96%   | 90% | 93%   | 44%     | 98%  | 76%  | 84%  | 77%     | 83%        | 27%            | 1.3 s       |

- **How the right answers were made.** The expected answer for each listing was drafted by code
  from the fields the source itself publishes, then checked by Claude, which corrected a few
  rules and two single labels (`eval/label-fixes.json`). **No person has reviewed them yet**, so
  treat the numbers as a first look, not a benchmark.
- **"Filled a blank"** is the share of fields the listing leaves empty that the model filled in
  anyway. Most of these are booking: a "Click here for tickets" link read as "registration
  required". The text check can't catch them, because the words are in the listing.
- Flyer photos aren't in this table: there are no real flyers in the set yet.
- Rerun it with `npm run eval -- run --models <names>`, then `npm run eval -- report`. Full
  results, with and without the text check, are in `eval/results.md`.

## Daily sync on Windows

```powershell
npm run schedule -- install   # daily task plus a catch-up at logon
npm run schedule -- status
npm run schedule -- remove
```
