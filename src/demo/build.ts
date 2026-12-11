import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toIcs } from "../calendar/ics.ts";
import type { Settings } from "../config/schema.ts";
import type { Db } from "../db/index.ts";
import type { Fetcher } from "../fetch/polite.ts";
import type { LatLng } from "../geo/distance.ts";
import { sourceHealth } from "../sync/health.ts";
import {
  type ApiContext,
  type Card,
  fullCard,
  listEvents,
  localToday,
  meta,
  weekView,
} from "../web/api.ts";
import { FONT_FILES } from "../web/fonts.ts";

/**
 * A read-only demo: one HTML file with the board, calendar and full cards, built from a snapshot
 * of real public listings. Everything is inline (CSS, JS, images); a small stand-in for fetch()
 * answers the app's API calls from the snapshot, so it makes no network calls and needs no server.
 *
 * Nothing personal goes in: drives are from a generic town center, the family is a sample
 * ("a 3 year old"), there are no "we're going" marks, and no mail or settings are read.
 */

export const DEMO_KID = "Sample kid";
/** Days of listings in the snapshot. */
const DAYS = 31;

export interface DemoOptions {
  db: Db;
  settings: Settings;
  /** A generic point (the town center), never a family's address. */
  townCenter: LatLng | null;
  /** For the weekend forecast at the town center (api.weather.gov); null leaves weather out. */
  fetcher?: Fetcher | null;
  townLabel: string;
  now: Date;
  publicDir: string;
}

function dataUri(type: string, text: string): string {
  return `data:${type};base64,${Buffer.from(text, "utf8").toString("base64")}`;
}

/** A sample kid who is three on the snapshot date; no real birthdate is used. */
function sampleBirthdate(today: string): string {
  const [y, m, d] = today.split("-");
  return `${Number(y) - 3}-${m}-${d === "29" && m === "02" ? "28" : d}`;
}

function scrub(card: Card): Card {
  return { ...card, going: false };
}

export async function buildDemo(options: DemoOptions): Promise<{ html: string; events: number }> {
  const today = localToday(options.now, options.settings.timezone);
  const settings: Settings = {
    ...options.settings,
    home: {
      label: options.townLabel,
      lat: options.townCenter?.lat ?? null,
      lng: options.townCenter?.lng ?? null,
    },
    kids: [{ name: DEMO_KID, birthdate: sampleBirthdate(today), nap: null }],
    meals: [],
    // The family's own places can name where they go; never in a shared demo.
    places: [],
    digest: { ...options.settings.digest, from: null, to: null },
  };
  const ctx: ApiContext = {
    db: options.db,
    settings,
    home: options.townCenter,
    now: () => options.now,
    fetcher: options.fetcher ?? null,
  };

  const all = listEvents(ctx, { kid: null, days: DAYS, all: true }).map(scrub);
  const picks = listEvents(ctx, { kid: null, days: DAYS, all: false }).map(scrub);
  const cards: Record<string, unknown> = {};
  for (const c of all) {
    const full = fullCard(ctx, c.id, null);
    if (!full) continue;
    const row = options.db
      .prepare(
        "SELECT id, title, description, starts_at, ends_at, venue_name, address, town, source_url FROM events WHERE id = ?",
      )
      .get(c.id) as Parameters<typeof toIcs>[0][number];
    cards[String(c.id)] = {
      ...full,
      going: false,
      icsUrl: dataUri("text/calendar", maskEmails(toIcs([row], options.now))),
    };
  }
  const m = { ...meta(ctx), demo: true };
  const wk = await weekView(ctx, null);
  const week = {
    ...wk,
    days: wk.days.map((d) => ({
      ...d,
      stops: d.stops.map((st) => ({ ...st, card: scrub(st.card) })),
      rainPlan: d.rainPlan.map(scrub),
      anyTime: d.anyTime.map(scrub),
    })),
    radar: wk.radar.map((x) => ({ ...x, card: scrub(x.card) })),
  };
  const snapshot = { meta: m, all, picks, cards, today, week };

  const read = (f: string) => readFileSync(join(options.publicDir, f), "utf8");
  const svg = (f: string) => dataUri("image/svg+xml", read(f));
  const css = read("app.css")
    .replace(/url\("\/cork\.svg"\)/g, `url("${svg("cork.svg")}")`)
    .replace(/url\("\/stamp-grain\.svg"\)/g, `url("${svg("stamp-grain.svg")}")`)
    .replace(/url\("\/tape\.svg"\)/g, `url("${svg("tape.svg")}")`)
    .replace(/url\("(\/fonts\/[a-z0-9-]+\.woff2)"\)/g, (_m, path: string) => {
      const file = FONT_FILES[path];
      if (!file) throw new Error(`demo: no font file for ${path}`);
      return `url("data:font/woff2;base64,${readFileSync(file).toString("base64")}")`;
    });
  const js = read("app.js");

  // Answers the app's own API calls from the snapshot. "Right now" and "we're going" need the
  // live app, so they say so instead of pretending.
  const shim = `
window.OUTINGS_DEMO = ${maskEmails(JSON.stringify(snapshot)).replace(/</g, "\\u003c")};
(function () {
  const D = window.OUTINGS_DEMO;
  const reply = (body, status) => Promise.resolve(new Response(JSON.stringify(body), {
    status: status || 200, headers: { "Content-Type": "application/json" } }));
  const addDays = (date, n) => { const d = new Date(date + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  window.fetch = function (input, init) {
    const url = new URL(String(input), "https://demo.invalid/");
    const p = url.pathname;
    if (init && init.method && init.method !== "GET") return reply({ error: "This is a read-only demo." }, 403);
    if (p === "/api/meta") return reply(D.meta);
    if (p === "/api/now") return reply({ napNow: false, events: [] });
    if (p === "/api/week") return reply(D.week);
    if (p === "/api/events") {
      const days = Number(url.searchParams.get("days") || 14);
      const list = url.searchParams.get("all") === "1" ? D.all : D.picks;
      const last = addDays(D.today, days - 1);
      return reply({ events: list.filter((c) => c.date <= last) });
    }
    const m = /^\\/api\\/events\\/(\\d+)$/.exec(p);
    if (m && D.cards[m[1]]) return reply(D.cards[m[1]]);
    return reply({ error: "Not in this demo snapshot." }, 404);
  };
})();`;

  const panel = calendarsPanel(options.db, today, all.length);
  const note = `<p class="demo-note" role="note">A read-only demo built from real public listings on ${today}, ranked for a sample 3 year old with drive times from ${escapeHtml(options.townLabel)} town center. "Right now" and "We're going" need the app running at home.</p>`;
  let html = read("index.html")
    .replace(/<link rel="preconnect"[^>]*>\s*/g, "")
    .replace(/<link\s+rel="stylesheet"\s+href="https:\/\/fonts\.googleapis\.com[^>]*>\s*/s, "")
    .replace(
      /<link rel="stylesheet" href="\/app\.css" \/>/,
      () =>
        `<style>\n${css}\n#now-button{display:none!important}\n.exports{display:none}\n#tab-family,#tab-setup{display:none!important}\n.demo-note{margin:.5rem 0 0;font:700 .85rem/1.4 var(--type);color:#2b1d0e;background:#f3ead2;display:inline-block;padding:.35rem .6rem;box-shadow:0 1px 2px rgb(40 22 6/.25)}\n.demo-sources{margin:.4rem 0 0;max-width:62rem;font:400 .85rem/1.45 var(--type);color:#2b1d0e;background:#f3ead2;padding:.35rem .6rem;box-shadow:0 1px 2px rgb(40 22 6/.25)}\n.demo-sources summary{cursor:pointer;font-weight:700}\n.demo-sources ul{margin:.4rem 0 .2rem;padding-left:1.1rem}\n.demo-sources i{font-style:normal;opacity:.75}\n</style>`,
    )
    .replace(
      /<script src="\/app\.js" defer><\/script>/,
      () => `<script>${shim}</script>\n<script>\n${js}\n</script>`,
    )
    .replace(/<\/header>/, () => `${note}${panel}</header>`);
  // Scripts run at the end of the document so the elements exist (the original used defer).
  const scripts = html.match(/<script>[\s\S]*?<\/script>\s*<script>[\s\S]*?<\/script>/)?.[0] ?? "";
  html = html.replace(scripts, "").replace("</body>", () => `${scripts}\n</body>`);
  html = html.replace(
    "<title>Outings</title>",
    '<title>Outings demo</title>\n    <meta name="claude:search" content="A read-only demo of Outings, a cork bulletin board of kid friendly local events. Browse pinned index cards, a post-it calendar and full event cards with drive times, ages, cost and why each one scored. Built from a snapshot of real public event listings." />',
  );
  if (/https?:\/\/fonts\./.test(html) || /src="\//.test(html) || /url\("\//.test(html))
    throw new Error("demo still loads something from outside");
  return { html, events: all.length };
}

/** Plain words for each adapter, so the panel says what kind of calendar each one is. */
const KIND: Record<string, string> = {
  ics: "iCal feed",
  "tec-rest": "The Events Calendar API",
  dutchess: "Destination Dutchess calendar",
  "llm-page": "plain page, read by a local model",
  newsletter: "newsletters and forwarded posts, read by a local model",
  jsonld: "schema.org events in a page",
  assabet: "Assabet Interactive library calendar",
  libcal: "LibCal library calendar",
  "engaged-patrons": "Engaged Patrons library calendar",
  librarymarket: "LibraryMarket library calendar",
  squarespace: "Squarespace events page",
  "nys-parks": "NY State Parks events",
  nps: "National Park Service API",
  eventbrite: "Eventbrite organizers",
};

/**
 * The calendars behind the board and how each did on its last sync. Names, kinds and counts
 * only: no addresses, mail accounts or keys, and messages that could name a person are left out.
 */
export function calendarsPanel(db: Db, today: string, shown: number): string {
  const kinds = new Map(
    (db.prepare("SELECT id, adapter FROM sources").all() as { id: string; adapter: string }[]).map(
      (r) => [r.id, r.adapter],
    ),
  );
  const merged = (
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE dedup_group_id IS NOT NULL AND dedup_group_id != id AND COALESCE(ends_at, starts_at) >= ?",
      )
      .get(today) as { n: number }
  ).n;
  const health = sourceHealth(db, today);
  const on = health.filter((s) => s.enabled);
  const rows = health.map((s) => {
    const word = !s.enabled
      ? "off"
      : s.lastStatus === null
        ? "not run yet"
        : s.lastStatus === "ok"
          ? "fine"
          : s.lastStatus === "warning"
            ? "needs a look"
            : "failed";
    const why = !s.enabled ? offReason(kinds.get(s.id)) : safeMessage(s.lastMessage, s.lastStatus);
    return `<li><b>${escapeHtml(s.name)}</b> <i>(${escapeHtml(KIND[kinds.get(s.id) ?? ""] ?? "calendar")})</i> ${word}${
      s.enabled ? `, ${s.upcoming} upcoming` : ""
    }${why ? `. ${escapeHtml(why)}` : ""}</li>`;
  });
  return `<details class="demo-sources"><summary>${on.length} calendars on, ${health.length - on.length} off. ${merged} duplicate listings merged into ${shown} events. How each calendar did</summary><ul>${rows.join("")}</ul></details>`;
}

function offReason(adapter: string | undefined): string {
  if (adapter === "eventbrite") return "Waits for a private Eventbrite token.";
  if (adapter === "newsletter") return "Waits for a mail account to read.";
  return "Built and tested, turned off in this setup.";
}

function safeMessage(message: string | null, status: string | null): string | null {
  if (!message || status === "ok" || message.includes("@")) return null;
  return message.replace(/https?:\/\/\S+/g, "the site").slice(0, 120);
}

/**
 * A public page should not hand out contact addresses, even ones a listing printed (some are a
 * volunteer's own mail). The app at home keeps the full text; the demo says where to look.
 */
export function maskEmails(text: string): string {
  return text.replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|org|net|edu|gov|us|info|io|co)\b/g,
    "(email in the source listing)",
  );
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
