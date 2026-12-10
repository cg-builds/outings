# Outings user guide

Finds things to do with kids near you. Outings reads the public event calendars of local
libraries, museums and tourism sites, keeps them in a small database on your own PC, and pins the
ones that fit your kid on a bulletin board: right age, close enough, not during nap or dinner.

It runs free: no accounts, no API keys, no paid services. Everything stays on your PC.

![The board: pinned index cards for this week's kid friendly events](img/board.png)

A read-only demo built from real listings is at
https://claude.ai/artifact/81wZmZvxP2hnANJtN9hkPS (a sample 3 year old, drives from the Hyde Park
town center).

## What it does

- **Board and calendar.** Events ranked for your kid. A drive of an hour or more only makes the
  cut for something one-of-a-kind. Each card says why it scored what it did, and every detail
  comes from the listing itself: a blank stays blank ("the source didn't say").
- **Weekend plan.** One planner page per day with leave-by times, the drive from the stop before,
  nap and meal warnings, the National Weather Service forecast, and an indoor plan when rain is
  likely. A "Book ahead" strip flags events that need registration.
- **We went.** Rate an outing, add a note and a photo. Loved ones score higher next time; misses
  score lower.
- **Ages coming up.** "At 4 (Mar 20): 3 more listed shows open up."
- **Around this time last year.** Annual events from past years that aren't listed yet.
- **Your go-to places.** Parks, libraries and play spaces you add yourself, shown on quiet or
  rainy days.
- **Calendar files and a weekly email.** Add one event or a whole month to any calendar app, or
  get the week's picks by email from your own Gmail.
- **Source packs.** Share the calendars you follow with another family as one small file.

![The weekend plan: a planner page per day and booking reminders](img/weekend.png)

## Install on Windows

Build the installer (it is not signed, so Windows SmartScreen will warn about it):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\build-installer.ps1
```

This writes `dist\Outings-Setup.exe` and `dist\Outings-portable.zip`. The installer is for your
Windows account only and needs no administrator rights:

- program files go to `%LOCALAPPDATA%\Programs\Outings`, with its own copy of Node;
- Start menu shortcuts for Outings and for removing it, and an entry under Settings > Apps;
- if you say yes, a daily task that fetches new events (and catches up at logon);
- then it opens the setup page.

Removing it keeps your events, settings and photos. They live in `%LOCALAPPDATA%\Outings` and
`%APPDATA%\Outings`; delete those folders to remove them too.

## Run from source

Needs Node 22.18 or newer (Node runs the TypeScript directly, no build step). Windows 11 is the
main target; macOS and Linux work for everything except the scheduler.

```powershell
npm install
npm run sync      # fetch every source
npm run serve     # open http://localhost:4517
```

If `npm install` fails with a node-gyp or Visual Studio error, run
`npm install --ignore-scripts` (better-sqlite3 ships prebuilt binaries) or update npm with
`npm install -g npm@11`.

## Set up

Open the **Setup** tab. It asks, one step at a time:

1. Where drives start (a town is fine). It is looked up once on OpenStreetMap.
2. Who the outings are for: name, birthday (to match age ranges), usual nap.
3. The longest drive you'd make, and meals to keep free.
4. The weekly email, if you want it: your Gmail address and a
   [Gmail app password](https://myaccount.google.com/apppasswords). The password is encrypted for
   your Windows account and never written to the settings file.
5. Calendars: download yours as a pack, or add another family's.

Answers go to `%APPDATA%\Outings\settings.yaml`, which you can also edit by hand. Every setting
is explained in [config/settings.example.yaml](../config/settings.example.yaml).

## Event sources

Sources live in `%APPDATA%\Outings\sources.yaml`. Outings prefers generic readers, so most places
need no code:

| Adapter           | Reads                                                                   |
| ----------------- | ----------------------------------------------------------------------- |
| `ics`             | any iCal feed (most library and town calendars offer one)               |
| `tec-rest`        | any WordPress site running The Events Calendar                          |
| `dutchess`        | the Destination Dutchess tourism calendar                               |
| `llm-page`        | an events page with no feed, read by a local model (see below)          |
| `newsletter`      | event newsletters in a Gmail label, read over IMAP with an app password |
| `jsonld`          | any page that marks its events up with schema.org (many CMS calendars)  |
| `assabet`         | Assabet Interactive library calendars (Red Hook, Pleasant Valley)       |
| `libcal`          | Springshare LibCal calendars, through their public iCal export          |
| `engaged-patrons` | Engaged Patrons library calendars (Starr, Tivoli)                       |
| `librarymarket`   | LibraryMarket calendars (librarycalendar.com), list pages only          |
| `squarespace`     | Squarespace event pages (Locust Grove)                                  |
| `nys-parks`       | parks.ny.gov events, filtered by region and park                        |
| `nps`             | National Park Service events API (free key, saved as a secret)          |
| `eventbrite`      | chosen Eventbrite organizers (private token, saved as a secret)         |

Not sure which one a site needs? `npm run detect -- https://some-library.org` looks at the page
and prints a block to paste into `sources.yaml`. Keys go in with
`npm run secret -- set api:nps` (pasted, never typed on the command line, never in a file in the
repo). Big regional calendars can set `kid_filter: true`. The full list of sources tried near Hyde
Park, and the newsletters worth subscribing to, is in [sources.md](sources.md).

It is a polite guest: a named user agent, at most one request per second per site, robots.txt
respected, and responses cached so unchanged pages aren't downloaded again. Failed requests are
retried with a growing pause. One source failing, or hanging past its timeout, never stops the
others, and events that drop out of a feed are kept, not deleted.

**Packs** share sources between families. Only public web calendars go in a pack, never a mail
account.

```powershell
npm run pack -- export --name "Our calendars" --area "Dutchess County, NY"
npm run pack -- import config\packs\dutchess-county.yaml --dry-run
```

## Reading messy listings with a local model

Pages without a feed, newsletters and flyer photos go through a model running on your own PC in
[Ollama](https://ollama.com). The model must answer in a fixed JSON shape, and a check then clears
any field whose words don't appear in the source text. Pick the model in `settings.yaml` under
`llm`. How four local models compare is in the [README](../README.md#results).

## Daily sync on Windows

```powershell
npm run schedule -- install   # daily task plus a catch-up at logon
npm run schedule -- status
npm run schedule -- remove
```

The task runs through a headless console host, so no window flashes up. A PC that was off at the
daily time catches up when it wakes or at the next logon.

## Commands

| Command                                  | What it does                                          |
| ---------------------------------------- | ----------------------------------------------------- |
| `npm run serve`                          | the board at http://localhost:4517                    |
| `npm run sync`                           | fetch every enabled source now                        |
| `npm run catch-up`                       | sync only if the last good run is over 20 hours old   |
| `npm run sources`                        | health of each source                                 |
| `npm run list -- --days 14`              | ranked events in the terminal                         |
| `npm run plan`                           | this weekend's plan with weather                      |
| `npm run digest -- --preview`            | write the weekly email to an HTML file to look at     |
| `npm run export-ics -- --going`          | one calendar file of the outings marked "we're going" |
| `npm run pack -- export` / `import FILE` | share or add public calendars                         |
| `npm run demo`                           | build `demo/index.html`, a read-only snapshot         |
| `npm run check`                          | typecheck, lint and tests                             |

## Privacy

- Your home, kids' birthdays, journal and photos are stored only on your PC, in
  `%LOCALAPPDATA%\Outings` and `%APPDATA%\Outings`. Nothing is uploaded.
- The only outside requests are to the event sources you list, OpenStreetMap (to place venues
  and your home, cached forever), the National Weather Service forecast, and Gmail if you turn
  the email on.
- The local web page answers only on this PC (127.0.0.1) and refuses requests from other sites.
- The demo builder uses a sample kid and the town center, never your settings.

## How it is built

See the [README](../README.md) and [architecture.md](architecture.md).
