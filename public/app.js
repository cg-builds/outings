// Outings board. Event text comes from outside sources, so everything is set with textContent.

const state = {
  meta: null,
  view: "board",
  now: false,
  range: "14",
  kid: null,
  freeOnly: false,
  all: false,
  events: [],
  lastFocus: null,
};

const $ = (id) => document.getElementById(id);

/** Tiny element builder: h("p", { className: "x" }, "text", child). */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "className") el.className = value;
    else if (key === "style")
      for (const [k, v] of Object.entries(value)) el.style.setProperty(k, v);
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) {
    let message = `The app answered ${res.status}.`;
    try {
      message = (await res.json()).error ?? message;
    } catch {}
    throw new Error(message);
  }
  return res.json();
}

// ---------- dates, in the family's time zone ----------

function tz() {
  return state.meta?.timezone ?? "America/New_York";
}

function fmt(iso, options) {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz(), ...options }).format(new Date(iso));
}

function dateOnlyFmt(date, options) {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(
    new Date(`${date}T12:00:00Z`),
  );
}

function whenShort(card) {
  if (!card.startsAt.includes("T")) {
    return `${dateOnlyFmt(card.startsAt, { weekday: "short", month: "short", day: "numeric" })}, time not listed`;
  }
  const day = fmt(card.startsAt, { weekday: "short", month: "short", day: "numeric" });
  return `${day} · ${timeOf(card.startsAt)}`;
}

function timeOf(iso) {
  return fmt(iso, { hour: "numeric", minute: "2-digit" });
}

function whenLong(card) {
  if (!card.startsAt.includes("T")) {
    const start = dateOnlyFmt(card.startsAt, { weekday: "long", month: "long", day: "numeric" });
    return `${start} (the source gives no time)`;
  }
  const day = fmt(card.startsAt, { weekday: "long", month: "long", day: "numeric" });
  if (!card.endsAt?.includes("T")) return `${day}, ${timeOf(card.startsAt)} (end not listed)`;
  const sameDay =
    fmt(card.startsAt, { dateStyle: "short" }) === fmt(card.endsAt, { dateStyle: "short" });
  if (sameDay) return `${day}, ${timeOf(card.startsAt)} to ${timeOf(card.endsAt)}`;
  return `${day}, ${timeOf(card.startsAt)} to ${fmt(card.endsAt, { month: "long", day: "numeric" })}`;
}

function addDays(date, n) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function weekdayOf(date) {
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}

/** Days to ask for, and the date filter for "This weekend". */
function rangeQuery() {
  const today = state.meta.today;
  if (state.range !== "weekend") return { days: Number(state.range), keep: () => true };
  const wd = weekdayOf(today);
  const saturday = wd === 0 ? addDays(today, -1) : addDays(today, (6 - wd + 7) % 7);
  const sunday = addDays(saturday, 1);
  const days = Math.max(1, (Date.parse(sunday) - Date.parse(today)) / 86400000 + 1);
  return { days, keep: (c) => c.date >= saturday && c.date <= sunday };
}

// ---------- labels ----------

function ageYears(months) {
  if (months === null || months === undefined) return null;
  if (months < 24) return `${months} months`;
  const y = Math.floor(months / 12);
  return `${y} yrs`;
}

function kidLine() {
  const m = state.meta;
  const kid = m.kids.find((k) => k.name === state.kid) ?? m.kids[0];
  const from = `from ${m.home}`;
  if (!kid) return `No kid set up yet. Add one in settings.yaml. Showing everything ${from}.`;
  const age = ageYears(kid.ageMonths);
  return age
    ? `for ${kid.name}, ${age}, ${from}`
    : `for ${kid.name} (add a birthdate to match ages), ${from}`;
}

/** Post-it color and its words, in the priority DESIGN.md implies. */
function postitKind(c) {
  if (c.going) return { color: "green", label: "We're going" };
  if (c.needsBooking)
    return { color: "pink", label: c.registrationOpensAt ? ticketsLabel(c) : "Register ahead" };
  if (c.worthTheDrive) return { color: "orange", label: "Worth the drive" };
  if (c.isNew) return { color: "yellow", label: "New this week" };
  if (c.regular) return { color: "blue", label: "A regular" };
  return { color: "plain", label: null };
}

function ticketsLabel(c) {
  const opens = c.registrationOpensAt;
  if (!opens?.includes("T")) return "Register ahead";
  return `Tickets ${fmt(opens, { weekday: "short" })} ${fmt(opens, { hour: "numeric", minute: "2-digit" }).replace(":00", "")}`;
}

function stampsFor(c) {
  const out = [];
  if (c.needsBooking)
    out.push({ text: c.registrationOpensAt ? ticketsLabel(c) : "Register ahead", tone: "" });
  if (c.worthTheDrive) out.push({ text: "Worth the drive", tone: "blue" });
  if (c.napConflict) out.push({ text: "Nap clash", tone: "dark" });
  if (c.isNew) out.push({ text: "New this week", tone: "dark" });
  if (c.regular) out.push({ text: "A regular", tone: "blue" });
  const seen = (c.alsoOn?.length ?? 0) + 1;
  if (seen > 1) out.push({ text: `On ${seen} calendars`, tone: "" });
  return out;
}

function paperFor(c) {
  const s = c.source.toLowerCase();
  if (s.includes("library")) return "paper-index";
  // Never a post-it hue: board paper must not read as a status color.
  if (s.includes("museum")) return c.id % 2 ? "paper-manila" : "paper-newsprint";
  return "paper-kraft";
}

/** A stable small tilt per event, so the board doesn't reshuffle on every load. */
function tilt(id, spread = 2.4) {
  const x = Math.sin(id * 12.9898) * 43758.5453;
  return `${((x - Math.floor(x)) * 2 - 1) * spread}deg`;
}

function facts(c) {
  const parts = [];
  if (c.driveMinutes !== null)
    parts.push(c.driveMinutes <= 1 ? "right nearby" : `${c.driveMinutes} min away`);
  else parts.push("drive time unknown");
  if (c.free) parts.push("free");
  else if (c.costText)
    parts.push(c.costText.length > 38 ? `${c.costText.slice(0, 36)}...` : c.costText);
  if (c.ageText) parts.push(c.ageText.length > 30 ? `${c.ageText.slice(0, 28)}...` : c.ageText);
  return parts.join(" · ");
}

/** The handwritten note: the good reasons, in plain words. */
function noteFor(c) {
  const good = c.reasons
    .filter((r) => r.startsWith("+") && !r.includes("no age given"))
    .map((r) => r.replace(/^\+\d+\s*/, ""));
  if (c.napConflict) return "Runs into nap time";
  if (good.length === 0) return null;
  return good.slice(0, 3).join(", ");
}

// ---------- board ----------

function flyer(c, index) {
  const featured = index === 0 && !state.now;
  const holder =
    c.id % 4 === 1
      ? h("span", {
          className: "tape",
          style: { "--tr": tilt(c.id + 3, 5), "--tw": `${70 + ((c.id * 7) % 50)}px` },
          "aria-hidden": "true",
        })
      : h("span", { className: `pin${c.id % 5 === 2 ? " brass" : ""}`, "aria-hidden": "true" });
  const note = noteFor(c);
  const stamps = stampsFor(c);
  return h(
    "button",
    {
      type: "button",
      className: `flyer ${paperFor(c)}${featured ? " featured" : ""}`,
      style: { "--r": tilt(c.id) },
      "aria-haspopup": "dialog",
      onclick: (e) => openCard(c.id, e.currentTarget),
    },
    holder,
    h("p", { className: "flyer-when" }, whenShort(c)),
    h("h2", { className: "flyer-title" }, c.title),
    h("p", { className: "flyer-where" }, [c.venue, c.town].filter(Boolean).join(", ") || c.source),
    h("p", { className: "flyer-facts" }, facts(c)),
    stamps.length
      ? h(
          "ul",
          { className: "stamps", "aria-label": "Labels" },
          stamps.map((s, i) =>
            h("li", { className: `stamp ${s.tone}`, style: { "--sr": tilt(c.id + i, 4) } }, s.text),
          ),
        )
      : null,
    note ? h("p", { className: "flyer-note" }, note) : null,
    c.going ? h("span", { className: "going-note" }, "We're going") : null,
  );
}

function emptyNote(title, text) {
  return h("div", { className: "note-empty" }, h("h2", {}, title), h("p", {}, text));
}

function renderBoard(cards) {
  const board = $("board");
  board.replaceChildren();
  if (cards.length === 0) {
    if (state.now) {
      board.append(
        emptyNote(
          "Nothing starting soon",
          "No good fit starts in the next three hours. Try the board for later today or this weekend.",
        ),
      );
    } else if (!state.meta.lastSync) {
      board.append(
        emptyNote(
          "The board is empty",
          "No events have been collected yet. Run npm run sync, then reload this page.",
        ),
      );
    } else {
      board.append(
        emptyNote(
          "Nothing pinned for these dates",
          "Try a longer range, or tick Show everything to see events that didn't make the cut.",
        ),
      );
    }
    return;
  }
  board.append(...cards.map((c, i) => flyer(c, i)));
}

// ---------- calendar ----------

function monthsCovered(cards) {
  const first = state.meta.today.slice(0, 7);
  const last =
    cards
      .map((c) => c.date.slice(0, 7))
      .sort()
      .at(-1) ?? first;
  const out = [];
  let [y, m] = first.split("-").map(Number);
  for (;;) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    out.push(key);
    if (key >= last || out.length >= 3) break;
    m += 1;
    if (m === 13) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

function postit(c) {
  const kind = postitKind(c);
  return h(
    "li",
    {},
    h(
      "button",
      {
        type: "button",
        className: `postit ${kind.color}`,
        style: { "--r": tilt(c.id, 2) },
        "aria-haspopup": "dialog",
        onclick: (e) => openCard(c.id, e.currentTarget),
      },
      kind.label ? h("span", { className: "postit-label" }, kind.label) : null,
      h("span", { className: "postit-title" }, c.title),
      h(
        "span",
        { className: "postit-time" },
        c.startsAt.includes("T") ? timeOf(c.startsAt) : "time not listed",
      ),
    ),
  );
}

/** At most four post-its per day; the rest wait behind a "more" note. */
function dayNotes(notes) {
  const list = h("ul", { className: "day-notes" }, notes.slice(0, 4).map(postit));
  if (notes.length > 4) {
    const more = h(
      "li",
      {},
      h(
        "button",
        {
          type: "button",
          className: "more-notes",
          onclick: (e) => {
            e.currentTarget.parentElement.replaceWith(...notes.slice(4).map(postit));
          },
        },
        `${notes.length - 4} more`,
      ),
    );
    list.append(more);
  }
  return list;
}

function legend() {
  const items = [
    ["yellow", "New this week"],
    ["pink", "Register or tickets"],
    ["green", "We're going"],
    ["blue", "A regular"],
    ["orange", "Worth the drive"],
    ["plain", "No label: on the list, nothing special"],
  ];
  return h(
    "ul",
    { className: "legend", "aria-label": "Post-it colors" },
    items.map(([color, text]) =>
      h(
        "li",
        {},
        h("span", {
          className: "swatch",
          style: { background: `var(--postit-${color})` },
          "aria-hidden": "true",
        }),
        text,
      ),
    ),
  );
}

function renderCalendar(cards) {
  const cal = $("calendar");
  cal.replaceChildren();
  const byDay = new Map();
  for (const c of cards) byDay.set(c.date, [...(byDay.get(c.date) ?? []), c]);
  for (const list of byDay.values()) list.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  for (const month of monthsCovered(cards)) {
    const first = `${month}-01`;
    const title = dateOnlyFmt(first, { month: "long", year: "numeric" });
    const grid = h(
      "div",
      { className: "month-grid" },
      names.map((n) => h("div", { className: "weekday", "aria-hidden": "true" }, n)),
    );
    const start = addDays(first, -weekdayOf(first));
    for (let i = 0; i < 42; i++) {
      const date = addDays(start, i);
      if (i >= 35 && date.slice(0, 7) !== month) break;
      const inMonth = date.slice(0, 7) === month;
      const notes = inMonth ? (byDay.get(date) ?? []) : [];
      const cls = [
        "day",
        inMonth ? "" : "outside",
        notes.length ? "" : "empty",
        date === state.meta.today ? "today" : "",
      ]
        .filter(Boolean)
        .join(" ");
      grid.append(
        h(
          "div",
          {
            className: cls,
            "aria-label": inMonth
              ? dateOnlyFmt(date, { weekday: "long", month: "long", day: "numeric" })
              : null,
          },
          h(
            "span",
            { className: "day-number", "data-weekday": names[weekdayOf(date)] },
            Number(date.slice(8)),
          ),
          notes.length ? dayNotes(notes) : null,
        ),
      );
    }
    cal.append(
      h(
        "section",
        { className: "calendar-page", "aria-label": title },
        h("span", { className: "pin", "aria-hidden": "true" }),
        h("h2", { className: "month-title" }, title),
        grid,
        legend(),
      ),
    );
  }
}

// ---------- full card ----------

const closeIcon = () => {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ["M5 5 19 19", "M19 5 5 19"]) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
};

function fact(label, value, missing) {
  return [
    h("dt", {}, label),
    h("dd", {}, value ? value : h("span", { className: "unknown" }, missing)),
  ];
}

/**
 * What to search the map for. Room and building names ("Miss Julie's Project Room, Pleasant
 * Valley Library") make map search miss, so the street address goes alone, from the house number
 * on. Without one, the saved location, then the venue and town.
 */
function mapQuery(card) {
  const parts = (card.address ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const street = parts.findIndex((p) => /^\d+[A-Za-z]?\s+\D/.test(p));
  if (street >= 0) return parts.slice(street).join(", ");
  if (typeof card.lat === "number" && typeof card.lng === "number") {
    return `${card.lat.toFixed(6)},${card.lng.toFixed(6)}`;
  }
  return [card.venue, card.address, card.town].filter(Boolean).join(", ") || null;
}

/** Google Maps search link: no key, and on a phone it opens the Maps app with directions ready. */
function mapLink(card) {
  const query = mapQuery(card);
  if (!query) return null;
  const url = new URL("https://www.google.com/maps/search/");
  url.searchParams.set("api", "1");
  url.searchParams.set("query", query);
  return url.toString();
}

async function openCard(id, from) {
  state.lastFocus = from ?? document.activeElement;
  const dialog = $("card-dialog");
  const box = $("full-card");
  box.replaceChildren(h("p", { className: "full-when" }, "Unpinning the card..."));
  box.style.setProperty("--from-r", from?.style.getPropertyValue("--r") || "-2deg");
  if (!dialog.open) dialog.showModal();
  try {
    const params = new URLSearchParams();
    if (state.kid) params.set("kid", state.kid);
    const card = await api(`/api/events/${id}?${params}`);
    renderFullCard(card);
  } catch (err) {
    box.replaceChildren(
      h(
        "button",
        {
          type: "button",
          className: "close",
          "aria-label": "Close",
          onclick: () => dialog.close(),
        },
        closeIcon(),
      ),
      h("p", { className: "full-when" }, "Couldn't open this card"),
      h("p", {}, err.message),
    );
  }
}

function renderFullCard(c) {
  const box = $("full-card");
  const parts = [];
  for (const part of [c.venue, c.address, c.town]) {
    if (part && !parts.some((p) => p.toLowerCase().includes(part.toLowerCase()))) parts.push(part);
  }
  const where = parts.join(", ");
  const map = mapLink(c);
  const why = c.reasons;
  const going = h(
    "button",
    {
      type: "button",
      className: "action",
      "aria-pressed": c.going ? "true" : "false",
      onclick: async (e) => {
        const btn = e.currentTarget;
        const next = btn.getAttribute("aria-pressed") !== "true";
        btn.disabled = true;
        try {
          await api(`/api/events/${c.id}/going`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ going: next }),
          });
          btn.setAttribute("aria-pressed", String(next));
          btn.textContent = next ? "We're going" : "Mark we're going";
          await load();
        } catch (err) {
          btn.textContent = `Didn't save: ${err.message}`;
        } finally {
          btn.disabled = false;
        }
      },
    },
    c.going ? "We're going" : "Mark we're going",
  );
  // replaceChildren turns null into the text "null", so drop empty parts first.
  const sections = [
    h(
      "button",
      {
        type: "button",
        className: "close",
        "aria-label": "Close card",
        onclick: () => $("card-dialog").close(),
      },
      closeIcon(),
    ),
    h(
      "header",
      { className: "full-head" },
      h("p", { className: "full-when" }, whenLong(c)),
      h("h2", { className: "full-title", id: "full-title" }, c.title),
    ),
    // Everything on the ruled part of the card; its rules start at its own top edge.
    h(
      "div",
      { className: "full-body" },
      h(
        "dl",
        { className: "facts" },
        fact("Where", where, "The source didn't say."),
        fact(
          "Drive",
          c.driveMinutes === null ? null : `about ${c.driveMinutes} min each way (estimate)`,
          "Unknown: the place couldn't be located.",
        ),
        fact("Cost", c.costText, "The source didn't say."),
        fact("Ages", c.ageText, "The source didn't say."),
        fact(
          "Book ahead",
          c.needsBooking
            ? c.registrationOpensAt
              ? ticketsLabel(c)
              : "Yes, the listing says to register or get tickets."
            : null,
          "Not mentioned in the listing.",
        ),
        fact("From", c.source, ""),
        c.alsoOn?.length ? fact("Also listed by", c.alsoOn.join(", "), "") : [],
      ),
      stampsFor(c).length
        ? h(
            "ul",
            { className: "stamps", "aria-label": "Labels" },
            stampsFor(c).map((s, i) =>
              h(
                "li",
                { className: `stamp ${s.tone}`, style: { "--sr": tilt(c.id + i, 4) } },
                s.text,
              ),
            ),
          )
        : null,
      why.length
        ? h(
            "div",
            { className: "why" },
            h("p", { style: { margin: "0" } }, `Why it scored ${c.score} (needs ${c.required}):`),
            h(
              "ul",
              {},
              why.map((w) => h("li", {}, w)),
            ),
          )
        : null,
      c.description
        ? h("p", { className: "description" }, c.description)
        : h("p", { className: "description unknown" }, "No description from the source."),
    ),
    h(
      "div",
      { className: "actions" },
      h(
        "a",
        { className: "action primary", href: c.icsUrl, download: "" },
        "Add to calendar (.ics)",
      ),
      h(
        "a",
        {
          className: "action",
          href: c.googleCalendarUrl,
          target: "_blank",
          rel: "noopener noreferrer",
        },
        "Google Calendar",
      ),
      going,
      c.sourceUrl
        ? h(
            "a",
            {
              className: "action",
              href: c.sourceUrl,
              target: "_blank",
              rel: "noopener noreferrer",
            },
            "Source page",
          )
        : null,
      map
        ? h(
            "a",
            { className: "action", href: map, target: "_blank", rel: "noopener noreferrer" },
            "Map",
          )
        : null,
    ),
  ];
  box.replaceChildren(...sections.filter(Boolean));
  box.querySelector(".close").focus();
}

// ---------- loading ----------

function renderSkeleton() {
  const board = $("board");
  board.replaceChildren(
    ...Array.from({ length: 6 }, () =>
      h("div", { className: "flyer skeleton", "aria-hidden": "true" }),
    ),
  );
}

// ---------- weekend ----------

function dayName(date) {
  return new Date(`${date}T12:00:00`).toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
  });
}

function weatherLine(w) {
  if (!w) return null;
  const parts = [w.forecast];
  if (w.high !== null) parts.push(`high ${w.high}°${w.unit ?? ""}`);
  if (w.precipChance) parts.push(`${w.precipChance}% chance of rain`);
  return parts.join(", ");
}

function openFrom(card) {
  return (e) => openCard(card.id, e.currentTarget);
}

function stopItem(s, i) {
  const c = s.card;
  const drive =
    s.driveFromPrevious === null
      ? "drive unknown"
      : `${s.driveFromPrevious} min ${i === 0 ? "from home" : "from the stop before"}`;
  return h(
    "li",
    { className: "stop" },
    h(
      "p",
      { className: "stop-time" },
      s.start ?? "Any time",
      s.end ? h("span", { className: "stop-end" }, ` to ${s.end}${s.endAssumed ? "?" : ""}`) : null,
    ),
    h(
      "div",
      { className: "stop-body" },
      h("button", { type: "button", className: "stop-title", onclick: openFrom(c) }, c.title),
      h(
        "p",
        { className: "stop-meta" },
        [c.venue, s.leaveBy ? `leave by ${s.leaveBy}` : null, drive].filter(Boolean).join(" · "),
      ),
      s.warnings.length
        ? h(
            "ul",
            { className: "stop-warn" },
            s.warnings.map((w) => h("li", {}, w)),
          )
        : null,
    ),
  );
}

function miniList(title, cards, className) {
  if (!cards.length) return null;
  return h(
    "div",
    { className },
    h("p", { className: "mini-title" }, title),
    h(
      "ul",
      {},
      cards.map((c) =>
        h(
          "li",
          {},
          h("button", { type: "button", className: "mini-link", onclick: openFrom(c) }, c.title),
          h("span", { className: "mini-when" }, ` ${whenShort(c)}`),
        ),
      ),
    ),
  );
}

/** The family's own go-to places on a day with nothing planned, or indoor ones when it's wet. */
function placesFallback(day, places) {
  const wet = day.weather?.wet ?? false;
  if (day.stops.length && !wet) return null;
  const fit = wet ? places.filter((p) => p.setting !== "outdoor") : places;
  if (!fit.length) return null;
  return h(
    "div",
    { className: "any-time" },
    h("p", { className: "mini-title" }, wet ? "Your indoor go-tos" : "Your go-to places"),
    h(
      "ul",
      {},
      fit.map((p) =>
        h(
          "li",
          {},
          p.url ? h("a", { href: p.url, target: "_blank", rel: "noopener" }, p.name) : p.name,
          p.hours ? h("span", { className: "mini-when" }, ` · ${p.hours}`) : null,
        ),
      ),
    ),
  );
}

function renderWeekend(week) {
  const days = week.days.map((d, i) =>
    h(
      "article",
      { className: "day-sheet", style: { "--r": tilt(i + 7, 1.2) } },
      h("span", { className: "pin", "aria-hidden": "true" }),
      h("h2", { className: "day-name" }, dayName(d.date)),
      d.weather
        ? h("p", { className: `day-weather${d.weather.wet ? " wet" : ""}` }, weatherLine(d.weather))
        : null,
      d.stops.length
        ? h("ol", { className: "stops" }, d.stops.map(stopItem))
        : h("p", { className: "stop-none" }, "Nothing recommended fits this day yet."),
      miniList("Open all day", d.anyTime, "any-time"),
      miniList("If it rains, indoors instead", d.rainPlan, "rain-plan"),
      placesFallback(d, week.places ?? []),
    ),
  );
  const radar = week.radar.length
    ? h(
        "section",
        { className: "radar", "aria-label": "Book ahead" },
        h("h2", { className: "radar-title" }, "Book ahead"),
        h(
          "ul",
          { className: "radar-list" },
          week.radar.map((x, i) =>
            h(
              "li",
              {
                className: `postit ${x.kind === "opens" ? "blue" : "pink"} radar-note`,
                style: { "--r": tilt(x.card.id + i, 2) },
              },
              h(
                "p",
                { className: "radar-kind" },
                x.kind === "opens"
                  ? `Registration opens ${dayName(x.when)}`
                  : `${dayName(x.when)}: book now`,
              ),
              h(
                "button",
                { type: "button", className: "radar-name", onclick: openFrom(x.card) },
                x.card.title,
              ),
              x.moreDates.length
                ? h("p", { className: "radar-more" }, `Also ${x.moreDates.map(dayName).join(", ")}`)
                : null,
            ),
          ),
        ),
      )
    : null;
  const params = new URLSearchParams({ days: "31" });
  if (state.kid) params.set("kid", state.kid);
  const going = new URLSearchParams(params);
  going.set("going", "1");
  const exports = h(
    "p",
    { className: "exports" },
    h(
      "a",
      { className: "action", href: `/api/calendar.ics?${going}`, download: "" },
      "Our outings (.ics)",
    ),
    h(
      "a",
      { className: "action", href: `/api/calendar.ics?${params}`, download: "" },
      "All picks, next month (.ics)",
    ),
  );
  $("weekend").replaceChildren(
    week.weatherNote ? h("p", { className: "weekend-note" }, week.weatherNote) : "",
    h("div", { className: "day-sheets" }, days),
    radar ?? "",
    exports,
  );
  $("status").textContent = week.days.length
    ? "This weekend, planned around drives, naps and meals."
    : "";
}

// ---------- family: we went, ages coming up, last year, own places ----------

const STARS = ["", "Not for us", "Meh", "OK", "Liked it", "Loved it"];

/** Five radio stars; returns the fieldset and a getter for the chosen rating. */
function starPicker(name, current) {
  const field = h(
    "fieldset",
    { className: "stars" },
    h("legend", { className: "visually-hidden" }, "How was it?"),
    [1, 2, 3, 4, 5].map((n) =>
      h(
        "label",
        { className: "star", title: STARS[n] },
        h("input", { type: "radio", name, value: String(n), checked: n === current }),
        h("span", { "aria-hidden": "true" }, "★"),
        h("span", { className: "visually-hidden" }, `${n}: ${STARS[n]}`),
      ),
    ),
  );
  const value = () => {
    const picked = field.querySelector("input:checked");
    return picked ? Number(picked.value) : null;
  };
  return { field, value };
}

function starsText(rating) {
  return rating ? `${"★".repeat(rating)}${"☆".repeat(5 - rating)} ${STARS[rating]}` : "No rating";
}

function journalForm(eventId, entry, done) {
  const picker = starPicker(`stars-${eventId}`, entry?.rating ?? null);
  const note = h("textarea", {
    className: "journal-note-input",
    rows: "3",
    maxlength: "2000",
    "aria-label": "Note",
  });
  note.value = entry?.note ?? "";
  const error = h("p", { className: "form-error", role: "alert" });
  const save = async (e) => {
    e.preventDefault();
    error.textContent = "";
    try {
      await api(`/api/events/${eventId}/journal`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rating: picker.value(), note: note.value, kid: entry?.kid ?? null }),
      });
      done();
    } catch (err) {
      error.textContent = err.message;
    }
  };
  return h(
    "form",
    { className: "journal-form", onsubmit: save },
    picker.field,
    h("label", { className: "journal-label" }, "What do you want to remember?", note),
    h("button", { type: "submit", className: "action primary" }, "Save"),
    error,
  );
}

function photoInput(entry, done) {
  const error = h("p", { className: "form-error", role: "alert" });
  const input = h("input", {
    type: "file",
    accept: "image/jpeg,image/png,image/webp",
    className: "visually-hidden",
    id: `photo-${entry.id}`,
    onchange: async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      error.textContent = "";
      try {
        await api(`/api/journal/${entry.id}/photo`, {
          method: "PUT",
          headers: { "Content-Type": file.type },
          body: file,
        });
        done();
      } catch (err) {
        error.textContent = err.message;
      }
    },
  });
  return h(
    "span",
    { className: "photo-pick" },
    input,
    h(
      "label",
      { className: "action", for: input.id },
      entry.hasPhoto ? "Change photo" : "Add photo",
    ),
    error,
  );
}

function journalCard(entry, i) {
  const reload = () => loadFamily();
  const body = h("div", { className: "journal-body" });
  const show = () =>
    body.replaceChildren(
      h("p", { className: "journal-stars" }, starsText(entry.rating)),
      entry.note ? h("p", { className: "journal-note" }, entry.note) : "",
      h(
        "p",
        { className: "journal-actions" },
        h("button", { type: "button", className: "action", onclick: edit }, "Edit"),
        photoInput(entry, reload),
        h(
          "button",
          {
            type: "button",
            className: "action quiet",
            onclick: async () => {
              if (!confirm(`Remove the note about "${entry.title}"?`)) return;
              await api(`/api/journal/${entry.id}`, { method: "DELETE" });
              reload();
            },
          },
          "Remove",
        ),
      ),
    );
  const edit = () =>
    entry.eventId
      ? body.replaceChildren(journalForm(entry.eventId, entry, reload))
      : alert("This listing is gone, so the note can't be edited.");
  show();
  return h(
    "li",
    { className: "journal-card", style: { "--r": tilt(entry.id + i, 1.4) } },
    h("span", { className: "pin", "aria-hidden": "true" }),
    entry.hasPhoto
      ? h("img", {
          className: "journal-photo",
          src: `/api/journal/${entry.id}/photo?v=${Date.now()}`,
          alt: `Photo from ${entry.title}`,
          loading: "lazy",
        })
      : null,
    h("h3", { className: "journal-title" }, entry.title),
    h(
      "p",
      { className: "journal-when" },
      [
        dateOnlyFmt(entry.wentOn, {
          weekday: "short",
          month: "short",
          day: "numeric",
          year: "numeric",
        }),
        entry.venue,
        entry.kid,
      ]
        .filter(Boolean)
        .join(" · "),
    ),
    body,
  );
}

function familySection(title, className, ...children) {
  return h(
    "section",
    { className: `family-section ${className}`, "aria-label": title },
    h("h2", { className: "radar-title" }, title),
    ...children,
  );
}

function renderFamily(f) {
  const awaiting = f.awaiting.length
    ? familySection(
        "Did you go?",
        "awaiting",
        h(
          "ul",
          { className: "radar-list awaiting-list" },
          f.awaiting.map((a, i) =>
            h(
              "li",
              { className: "postit awaiting-note", style: { "--r": tilt(a.id + i, 1.5) } },
              h("p", { className: "radar-kind" }, dayName(a.date)),
              h("p", { className: "radar-name" }, a.title),
              journalForm(a.id, null, () => loadFamily()),
            ),
          ),
        ),
      )
    : null;
  const journal = familySection(
    "We went",
    "journal",
    f.journal.length
      ? h("ul", { className: "journal-list" }, f.journal.map(journalCard))
      : h(
          "p",
          { className: "family-empty" },
          'After an outing you marked "We\'re going", it shows up here to rate. Loved ones score higher next time; misses score lower.',
        ),
  );
  const ages = f.milestones.some((k) => k.ages.length)
    ? familySection(
        "Ages coming up",
        "milestones",
        h(
          "ul",
          { className: "plain-list" },
          f.milestones.flatMap((k) =>
            k.ages.map((m) =>
              h(
                "li",
                {},
                h(
                  "strong",
                  {},
                  `${f.milestones.length > 1 ? `${k.kid} at` : "At"} ${m.label}${
                    m.date
                      ? ` (${dateOnlyFmt(m.date, { month: "short", day: "numeric", year: "numeric" })})`
                      : ""
                  }: `,
                ),
                `${m.shows.join(", ")}${m.count > m.shows.length ? ` and ${m.count - m.shows.length} more` : ""} in your listings start at this age.`,
              ),
            ),
          ),
        ),
      )
    : null;
  const staples = f.staples.length
    ? familySection(
        "Around this time last year",
        "staples",
        h(
          "ul",
          { className: "plain-list" },
          f.staples.map((st) =>
            h(
              "li",
              {},
              st.sourceUrl
                ? h("a", { href: st.sourceUrl, target: "_blank", rel: "noopener" }, st.title)
                : st.title,
              ` · ${[st.venue, dateOnlyFmt(st.lastDate, { month: "short", day: "numeric", year: "numeric" })].filter(Boolean).join(", ")}`,
              st.years > 1 ? ` · ${st.years} years running` : "",
              ". Not listed yet this year.",
            ),
          ),
        ),
      )
    : null;
  const places = familySection(
    "Our go-to places",
    "places",
    f.places.length
      ? h(
          "ul",
          { className: "plain-list" },
          f.places.map((p) =>
            h(
              "li",
              {},
              h(
                "strong",
                {},
                p.url ? h("a", { href: p.url, target: "_blank", rel: "noopener" }, p.name) : p.name,
              ),
              ` · ${p.setting}`,
              [p.kind, p.address, p.hours, p.note].filter(Boolean).map((x) => ` · ${x}`),
            ),
          ),
        )
      : h(
          "p",
          { className: "family-empty" },
          "Add your own parks, libraries and play spaces under places: in settings.yaml. They show here for slow or rainy days.",
        ),
  );
  $("family").replaceChildren(
    h(
      "div",
      { className: "family-page" },
      awaiting ?? "",
      journal,
      ages ?? "",
      staples ?? "",
      places,
    ),
  );
  $("status").textContent = "Your outings, and what's coming up.";
}

async function loadFamily() {
  try {
    renderFamily(await api("/api/family"));
  } catch (err) {
    $("family").replaceChildren(
      emptyNote(
        "Couldn't load the family page",
        `${err.message} Is the Outings app still running?`,
      ),
    );
  }
}

// ---------- setup wizard: plain questions, one step at a time ----------

function field(label, input, hint) {
  return h(
    "label",
    { className: "setup-field" },
    h("span", { className: "setup-label" }, label),
    input,
    hint ? h("span", { className: "setup-hint" }, hint) : null,
  );
}

function textInput(value, props = {}) {
  const el = h("input", { type: "text", ...props });
  el.value = value ?? "";
  return el;
}

function kidRow(kid, remove) {
  const name = textInput(kid.name, { required: true, maxlength: "40", autocomplete: "off" });
  const birth = textInput(kid.birthdate, { type: "date" });
  const napStart = textInput(kid.nap?.start, { type: "time" });
  const napEnd = textInput(kid.nap?.end, { type: "time" });
  const row = h(
    "fieldset",
    { className: "setup-kid" },
    h("legend", {}, kid.name || "A kid"),
    field("First name or nickname", name),
    field("Birthday", birth, "Used only on this PC, to match age ranges. Leave empty to skip."),
    h(
      "div",
      { className: "setup-pair" },
      field("Usual nap from", napStart),
      field("to", napEnd, "Leave empty if no nap."),
    ),
    h(
      "button",
      { type: "button", className: "action quiet", onclick: () => remove(row) },
      "Remove",
    ),
  );
  row.read = () => ({
    name: name.value.trim(),
    birthdate: birth.value || null,
    nap: napStart.value && napEnd.value ? { start: napStart.value, end: napEnd.value } : null,
  });
  return row;
}

function mealRow(meal, remove) {
  const name = textInput(meal.name, { maxlength: "40", placeholder: "dinner" });
  const start = textInput(meal.start, { type: "time" });
  const end = textInput(meal.end, { type: "time" });
  const row = h(
    "div",
    { className: "setup-pair setup-meal" },
    field("Meal", name),
    field("from", start),
    field("to", end),
    h(
      "button",
      { type: "button", className: "action quiet", onclick: () => remove(row) },
      "Remove",
    ),
  );
  row.read = () => ({ name: name.value.trim(), start: start.value, end: end.value });
  return row;
}

function renderSetup(view) {
  const home = textInput(view.home, {
    required: true,
    maxlength: "200",
    autocomplete: "street-address",
  });
  const kids = h("div", { className: "setup-list" });
  const removeFrom = (row) => row.remove();
  for (const k of view.kids) kids.append(kidRow(k, removeFrom));
  const minutes = textInput(String(view.maxMinutes), {
    type: "number",
    min: "5",
    max: "240",
    step: "5",
  });
  const meals = h("div", { className: "setup-list" });
  for (const m of view.meals) meals.append(mealRow(m, removeFrom));
  const digestOn = h("input", { type: "checkbox", checked: view.digest.enabled });
  const address = textInput(view.digest.address, {
    type: "email",
    autocomplete: "email",
    maxlength: "200",
  });
  const password = h("input", { type: "password", autocomplete: "new-password", maxlength: "200" });
  const steps = [
    h(
      "fieldset",
      { className: "setup-step" },
      h("legend", {}, "1. Where do drives start?"),
      field(
        "Your town or address",
        home,
        "Looked up once on OpenStreetMap to estimate drive times. Saved only on this PC.",
      ),
    ),
    h(
      "fieldset",
      { className: "setup-step" },
      h("legend", {}, "2. Who are the outings for?"),
      kids,
      h(
        "button",
        {
          type: "button",
          className: "action",
          onclick: () => kids.append(kidRow({ name: "", birthdate: null, nap: null }, removeFrom)),
        },
        "Add a kid",
      ),
    ),
    h(
      "fieldset",
      { className: "setup-step" },
      h("legend", {}, "3. Drives and meals"),
      field(
        "Longest drive, in minutes",
        minutes,
        "Past an hour, only one-of-a-kind events make the cut.",
      ),
      h("p", { className: "setup-hint" }, "Meals the weekend plan keeps free:"),
      meals,
      h(
        "button",
        {
          type: "button",
          className: "action",
          onclick: () => meals.append(mealRow({}, removeFrom)),
        },
        "Add a meal",
      ),
    ),
    h(
      "fieldset",
      { className: "setup-step" },
      h("legend", {}, "4. A weekly email (optional)"),
      h("label", { className: "check setup-check" }, digestOn, " Email us the week's picks"),
      field("Your Gmail address", address, "The email is sent from and to this address."),
      field(
        view.passwordSaved
          ? "Gmail app password (saved; type a new one to replace it)"
          : "Gmail app password",
        password,
        "Make one at myaccount.google.com/apppasswords. It is encrypted for your Windows account and never written to the settings file.",
      ),
    ),
  ];
  steps.push(packStep());
  const error = h("div", { className: "form-error", role: "alert" });
  const saved = h("p", { className: "setup-saved", role: "status" });
  let at = 0;
  const back = h("button", { type: "button", className: "action" }, "Back");
  const next = h("button", { type: "button", className: "action primary" }, "Next");
  const save = h("button", { type: "submit", className: "action primary" }, "Save");
  const progress = h("p", { className: "setup-progress" });
  const show = () => {
    steps.forEach((st, i) => {
      st.hidden = i !== at;
    });
    back.hidden = at === 0;
    next.hidden = at === steps.length - 1;
    save.hidden = at !== steps.length - 1;
    progress.textContent = `Step ${at + 1} of ${steps.length}`;
    steps[at].querySelector("input")?.focus();
  };
  back.addEventListener("click", () => {
    at = Math.max(0, at - 1);
    show();
  });
  next.addEventListener("click", () => {
    if (!Array.from(steps[at].querySelectorAll("input")).every((i) => i.reportValidity())) return;
    at = Math.min(steps.length - 1, at + 1);
    show();
  });
  const submit = async (e) => {
    e.preventDefault();
    error.replaceChildren();
    saved.textContent = "";
    save.disabled = true;
    try {
      const res = await fetch("/api/setup", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          home: home.value,
          kids: [...kids.children].map((r) => r.read()),
          maxMinutes: Number(minutes.value),
          meals: [...meals.children].map((r) => r.read()).filter((m) => m.name || m.start || m.end),
          digest: { enabled: digestOn.checked, address: address.value.trim() || null },
          password: password.value || undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        error.append(
          h("p", {}, body.error ?? `The app answered ${res.status}.`),
          body.problems
            ? h(
                "ul",
                {},
                body.problems.map((p) => h("li", {}, `${p.path}: ${p.message}`)),
              )
            : "",
        );
        return;
      }
      password.value = "";
      state.meta = await api("/api/meta");
      kidPicker();
      footnote();
      saved.textContent = body.homeLocated
        ? "Saved. The board now uses these answers."
        : "Saved, but your home couldn't be found on the map. Try a town name.";
      renderSetup(body);
      $("setup").querySelector(".setup-saved").textContent = saved.textContent;
    } catch (err) {
      error.append(h("p", {}, err.message));
    } finally {
      save.disabled = false;
    }
  };
  $("setup").replaceChildren(
    h(
      "form",
      { className: "setup-sheet", onsubmit: submit, novalidate: true },
      h("span", { className: "pin", "aria-hidden": "true" }),
      h("h2", { className: "day-name" }, "Set up Outings"),
      progress,
      ...steps,
      error,
      h("p", { className: "setup-buttons" }, back, next, save),
      saved,
    ),
  );
  show();
  $("status").textContent = "A few questions. Everything stays on this PC.";
}

/** Step 5: share the calendars we follow, or add another family's pack. */
function packStep() {
  const result = h("div", { className: "pack-result", role: "status" });
  const error = h("p", { className: "form-error", role: "alert" });
  let pending = null;
  const send = async (text, dry) => {
    const res = await fetch(`/api/pack${dry ? "?dry=1" : ""}`, {
      method: "PUT",
      headers: { "Content-Type": "application/yaml" },
      body: text,
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `The app answered ${res.status}.`);
    return body;
  };
  const show = (plan) => {
    const confirmButton = h(
      "button",
      {
        type: "button",
        className: "action primary",
        onclick: async () => {
          error.textContent = "";
          try {
            const done = await send(pending, false);
            pending = null;
            result.replaceChildren(
              h(
                "p",
                { className: "setup-saved" },
                `Added ${done.add.length} ${done.add.length === 1 ? "calendar" : "calendars"}. They're fetched at the next sync.`,
              ),
            );
          } catch (err) {
            error.textContent = err.message;
          }
        },
      },
      `Add ${plan.add.length} ${plan.add.length === 1 ? "calendar" : "calendars"}`,
    );
    result.replaceChildren(
      h("p", { className: "setup-label" }, `"${plan.name}"${plan.area ? `, ${plan.area}` : ""}`),
      h(
        "ul",
        { className: "pack-plan" },
        plan.add.map((a) => h("li", {}, `New: ${a.name}`)),
        plan.skip.map((x) => h("li", { className: "setup-hint" }, `Skipped ${x.id}: ${x.reason}`)),
      ),
      plan.add.length
        ? confirmButton
        : h("p", { className: "setup-hint" }, "Nothing new in this pack."),
    );
  };
  const file = h("input", {
    type: "file",
    accept: ".yaml,.yml,text/yaml",
    id: "pack-file",
    className: "visually-hidden",
    onchange: async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f) return;
      error.textContent = "";
      result.replaceChildren();
      try {
        if (f.size > 65536) throw new Error("That file is too big to be a pack.");
        pending = await f.text();
        show(await send(pending, true));
      } catch (err) {
        error.textContent = err.message;
      }
    },
  });
  return h(
    "fieldset",
    { className: "setup-step" },
    h("legend", {}, "5. Calendars"),
    h(
      "p",
      { className: "setup-hint" },
      "A pack is a small file listing public event calendars. Share yours with another family, or add theirs. Packs never include email accounts or passwords.",
    ),
    h(
      "p",
      { className: "setup-buttons" },
      h(
        "a",
        { className: "action", href: "/api/pack", download: "outings-pack.yaml" },
        "Download our calendars",
      ),
      h(
        "span",
        { className: "photo-pick" },
        file,
        h("label", { className: "action", for: "pack-file" }, "Add a pack"),
      ),
    ),
    error,
    result,
    sourceHealthList(),
  );
}

/** How each calendar did on its last sync, so a quiet or broken one is easy to spot. */
function sourceHealthList() {
  const list = h("ul", { className: "pack-plan source-health" });
  const box = h(
    "div",
    {},
    h("p", { className: "setup-label" }, "How each calendar did last time"),
    list,
  );
  api("/api/sources")
    .then(({ sources }) => {
      if (!sources.length) {
        list.replaceChildren(h("li", { className: "setup-hint" }, "No sync has run yet."));
        return;
      }
      list.replaceChildren(
        ...sources.map((s) => {
          const word = !s.enabled
            ? "off"
            : s.lastStatus === null
              ? "not run yet"
              : s.lastStatus === "ok"
                ? "fine"
                : s.lastStatus === "warning"
                  ? "needs a look"
                  : "failed";
          const good = s.lastGoodAt ? s.lastGoodAt.slice(0, 10) : "never";
          return h(
            "li",
            { className: s.lastStatus === "ok" || !s.enabled ? "" : "setup-hint" },
            `${s.name}: ${word}. Last good ${good}, found ${s.lastFound ?? "-"}, ${s.upcoming} upcoming.`,
            s.lastMessage && s.lastStatus !== "ok" ? h("br") : "",
            s.lastMessage && s.lastStatus !== "ok" ? s.lastMessage : "",
          );
        }),
      );
    })
    .catch(() => list.replaceChildren(h("li", { className: "setup-hint" }, "Couldn't load.")));
  return box;
}

async function loadSetup() {
  try {
    renderSetup(await api("/api/setup"));
  } catch (err) {
    $("setup").replaceChildren(emptyNote("Couldn't load setup", err.message));
  }
}

const PANELS = ["weekend", "family", "setup"];

function render() {
  const { keep } = rangeQuery();
  let cards = state.events.filter(keep);
  if (state.freeOnly) cards = cards.filter((c) => c.free);
  const boardOn = state.view === "board" || state.now;
  $("board").hidden = !boardOn;
  $("calendar").hidden = boardOn;
  for (const p of PANELS) $(p).hidden = true;
  if (boardOn) renderBoard(cards);
  else renderCalendar(cards);
  const label = state.now ? "starting in the next 3 hours" : "pinned";
  const hiddenNote = state.all ? "" : " Tick Show everything to see the rest.";
  $("status").textContent = state.napNow
    ? "Shh, it's nap time right now. Here's what fits after."
    : cards.length
      ? `${cards.length} ${cards.length === 1 ? "outing" : "outings"} ${label}.${state.now ? "" : hiddenNote}`
      : "";
}

async function load() {
  const params = new URLSearchParams();
  if (state.kid) params.set("kid", state.kid);
  try {
    if (PANELS.includes(state.view) && !state.now) {
      $("board").hidden = true;
      $("calendar").hidden = true;
      for (const p of PANELS) $(p).hidden = p !== state.view;
      if (state.view === "weekend") renderWeekend(await api(`/api/week?${params}`));
      else if (state.view === "family") await loadFamily();
      else await loadSetup();
      return;
    }
    if (state.now) {
      const res = await api(`/api/now?${params}`);
      state.events = res.events;
      state.napNow = res.napNow;
    } else {
      params.set("days", String(rangeQuery().days));
      if (state.all) params.set("all", "1");
      const res = await api(`/api/events?${params}`);
      state.events = res.events;
      state.napNow = false;
    }
    render();
  } catch (err) {
    $(PANELS.includes(state.view) && !state.now ? state.view : "board").replaceChildren(
      emptyNote("Couldn't load the board", `${err.message} Is the Outings app still running?`),
    );
  }
}

function setView(view) {
  state.view = view;
  state.now = false;
  $("now-button").setAttribute("aria-pressed", "false");
  for (const [id, v] of [
    ["tab-board", "board"],
    ["tab-calendar", "calendar"],
    ["tab-weekend", "weekend"],
    ["tab-family", "family"],
    ["tab-setup", "setup"],
  ]) {
    $(id).setAttribute("aria-selected", String(v === view));
  }
  // The weekend plan has its own range and picks, so the board's filters don't apply there.
  for (const id of ["range", "free-only", "show-all", "now-button"]) {
    const el = $(id);
    (el.closest("label") ?? el).hidden = PANELS.includes(view);
  }
  // The view lives in the address, so a bookmark or reload keeps it.
  history.replaceState(null, "", view === "board" ? location.pathname : `#/${view}`);
  load();
}

function footnote() {
  const m = state.meta;
  const synced = m.lastSync
    ? `Last sync ${fmt(m.lastSync, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}.`
    : "Not synced yet.";
  const drive = m.homeLocated
    ? `Drive times are estimates from ${m.home}, up to ${m.maxDriveMinutes} minutes.`
    : `Home "${m.home}" couldn't be located, so drive times are unknown.`;
  $("footnote").replaceChildren(
    h("p", {}, `${synced} ${drive} Every detail comes from the event's source.`),
  );
}

/** The kid picker shows only with two or more kids; setup can change the list. */
function kidPicker() {
  const kids = state.meta.kids;
  $("kid-field").hidden = kids.length < 2;
  $("kid").replaceChildren(...kids.map((k) => h("option", { value: k.name }, k.name)));
  if (!kids.some((k) => k.name === state.kid)) state.kid = kids[0]?.name ?? null;
  if (state.kid) $("kid").value = state.kid;
  $("kid-line").textContent = kidLine();
}

async function init() {
  renderSkeleton();
  try {
    state.meta = await api("/api/meta");
  } catch (err) {
    $("board").replaceChildren(emptyNote("Couldn't reach the app", err.message));
    return;
  }
  const kids = state.meta.kids;
  $("kid").addEventListener("change", (e) => {
    state.kid = e.target.value;
    $("kid-line").textContent = kidLine();
    load();
  });
  kidPicker();
  footnote();

  $("tab-board").addEventListener("click", () => setView("board"));
  $("tab-calendar").addEventListener("click", () => setView("calendar"));
  $("tab-weekend").addEventListener("click", () => setView("weekend"));
  $("tab-family").addEventListener("click", () => setView("family"));
  $("tab-setup").addEventListener("click", () => setView("setup"));
  $("now-button").addEventListener("click", (e) => {
    state.now = !state.now;
    e.currentTarget.setAttribute("aria-pressed", String(state.now));
    load();
  });
  $("range").addEventListener("change", (e) => {
    state.range = e.target.value;
    load();
  });
  $("free-only").addEventListener("change", (e) => {
    state.freeOnly = e.target.checked;
    render();
  });
  $("show-all").addEventListener("change", (e) => {
    state.all = e.target.checked;
    load();
  });
  const dialog = $("card-dialog");
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => state.lastFocus?.focus?.());
  if (location.hash === "#/calendar") setView("calendar");
  else if (location.hash === "#/weekend") setView("weekend");
  else if (location.hash === "#/family") setView("family");
  else if (location.hash === "#/setup" || !kids.length) setView("setup");
  else await load();
  // #/event/123 opens that card, so links from the weekly digest land on it.
  const linked = /^#\/event\/(\d+)$/.exec(location.hash);
  if (linked) openCard(Number(linked[1]), null);
}

init();
