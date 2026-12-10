# Event sources near Hyde Park, NY

Where Outings looks for events for a family in Hyde Park, NY, which adapter reads each place, and
what a live check from a home PC found on 2026-12-10. Each source is in
`config/sources.example.yaml`. Find the adapter for a new site with
`npm run detect -- https://some-site.org`.

Status words: **live** means it synced events on 2026-12-10. **Off** means it is in the example
config with `enabled: false`, and the reason is given.

## Libraries

| Source                               | Adapter           | Address read                                                      | Status on 2026-12-10                                                                                                                                      |
| ------------------------------------ | ----------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hyde Park Free Library               | `ics`             | hydeparklibrary.org/feed/my-calendar-ics/                         | live, 145 events                                                                                                                                          |
| Staatsburg Library                   | `ics`             | staatsburglibrary.org/feed/my-calendar-ics/ (My Calendar plugin)  | live, 23 events                                                                                                                                           |
| Starr Library, Rhinebeck             | `engaged-patrons` | engagedpatrons.org/EventsCalendar.cfm?SiteID=3635                 | live, 20 events                                                                                                                                           |
| Tivoli Free Library                  | `engaged-patrons` | engagedpatrons.org/EventsCalendar.cfm?SiteID=6141                 | live, 20 events                                                                                                                                           |
| Red Hook Public Library              | `assabet`         | redhooklibrary.assabetinteractive.com/calendar/                   | live, 162 events                                                                                                                                          |
| Pleasant Valley Free Library         | `assabet`         | pleasantvalleylibrary.assabetinteractive.com/calendar/            | live, 206 events                                                                                                                                          |
| Kingston Library                     | `assabet`         | kingstonlibrary.assabetinteractive.com/calendar/                  | live, 90 events                                                                                                                                           |
| Poughkeepsie Public Library District | `librarymarket`   | poughkeepsie.librarycalendar.com/events/list (children age group) | live, 45 events. robots.txt disallows the calendar; read anyway on the family's decision, at most one list read a day, list pages only, honest user agent |
| Morton Memorial Library, Rhinecliff  | `libcal`          | mortonlibrary.libcal.com, calendar 21842                          | off: the LibCal robots.txt asks every bot to stay out                                                                                                     |
| Clinton Community Library            | none              | clintonlibrary.org                                                | not reached: the site did not answer                                                                                                                      |

## Venues

| Source                       | Adapter       | Status on 2026-12-10                                                                           |
| ---------------------------- | ------------- | ---------------------------------------------------------------------------------------------- |
| Mid-Hudson Discovery Museum  | `tec-rest`    | live, 34 events                                                                                |
| Locust Grove Estate          | `squarespace` | live, 5 events (lgny.org/upcomingevents)                                                       |
| Walkway Over the Hudson      | none          | walkway.org did not answer within 60 seconds. Its events also appear on the NYS Parks calendar |
| Stony Kill Farm              | none          | no feed, no Tribe REST, no schema.org events. Could use `llm-page` with the local model        |
| Wilderstein                  | none          | no feed found on the home page; /events is a 404                                               |
| Hudson River Maritime Museum | none          | no feed; `?ical=1` redirects to a plain page. Could use `llm-page`                             |
| Bardavon                     | none          | no feed; /feed/ redirects away. Could use `llm-page`                                           |

## Regional calendars

| Source                                   | Adapter      | Status on 2026-12-10                                                                                                         |
| ---------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Destination Dutchess, Family Fun         | `dutchess`   | live, 62 events                                                                                                              |
| Hudson Valley Tourism                    | `tec-rest`   | live, 12 kid friendly events kept, 7 left out by `kid_filter` (travelhudsonvalley.com Tribe REST)                            |
| National Park Service (hofr, vama, elro) | `nps`        | reached with the saved key; the API lists no events for these three parks right now, so the source shows a warning           |
| NY State Parks (Taconic and Palisades)   | `nys-parks`  | off: parks.ny.gov robots.txt forbids the region filter and asks for 5 minutes between requests. Built and tested on fixtures |
| Chronogram Kids and Family               | none         | not built: calendar.chronogram.com robots.txt disallows /hudsonvalley/EventSearch                                            |
| Eventbrite organizers                    | `eventbrite` | off until a private token is saved with `npm run secret -- set api:eventbrite` and real organizer ids are filled in          |

## Newsletters and forwarded posts

The `newsletter` source reads one Gmail label over IMAP with the app password from the Setup tab.
It reads only the senders listed under `senders:` plus anything the family forwards from its own
address (Facebook or Instagram shares, flyers). The local Ollama model turns each message into
events as validated JSON; past and undated items are dropped. It starts off in the example config:
set `user:` to the Gmail address and `enabled: true` once the app password is saved.

Newsletters worth subscribing to (signup pages checked on 2026-12-10; subscribe yourself, then add a
Gmail filter that files them under the `Outings` label):

| Newsletter                                               | Signup                                                                                         |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Macaroni KID Poughkeepsie, Pleasant Valley, Dover Plains | https://poughkeepsie.macaronikid.com/subscribe                                                 |
| KidsOutAndAbout Hudson Valley                            | https://hudsonvalley.kidsoutandabout.com/content/free-weekly-e-newsletter-signup-hudson-valley |
| Starr Library newsletter                                 | https://starrlibrary.org/starr-newsletter/                                                     |
| Hudson Valley Parent                                     | hvparent.com did not answer from this PC; look for its newsletter signup in a browser          |

## Secrets

API keys never go in `sources.yaml` or the repo. `npm run secret -- set api:nps` reads the key from
the keyboard and saves it in `%APPDATA%\Outings\secrets.json`, encrypted with Windows DPAPI. The key
travels in a request header, which is never written to the disk cache or the logs.
