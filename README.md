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

On first run Outings copies `config/sources.example.yaml` and `config/settings.example.yaml` to
`%APPDATA%\Outings\`. Edit those copies to add your own sources. The database, HTTP cache and logs
live in `%LOCALAPPDATA%\Outings\`.

## Daily sync on Windows

```powershell
npm run schedule -- install   # daily task plus a catch-up at logon
npm run schedule -- status
npm run schedule -- remove
```
