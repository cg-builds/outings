import { googleCalendarUrl, locationText, toIcs } from "../calendar/ics.ts";
import type { RadarItem } from "../planner/radar.ts";
import type { PlanDay } from "../planner/weekend.ts";
import { clock } from "../planner/weekend.ts";
import type { RankedEvent } from "../scoring/rank.ts";

/**
 * The weekly digest: this weekend's plan, what to book, and the best picks for the next two
 * weeks. Plain text and HTML, every pick with a Google Calendar link (works on any phone) and
 * the weekend plan attached as an .ics file. Facts come only from the stored listings.
 */

export interface DigestInput {
  kidName: string | null;
  today: string;
  timeZone: string;
  plan: PlanDay[];
  radar: RadarItem[];
  picks: RankedEvent[];
  /** Where the board runs on the family PC, for "open in Outings" links. */
  boardUrl: string;
}

export interface Digest {
  subject: string;
  text: string;
  html: string;
  ics: string | null;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function dayName(date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "short",
    day: "numeric",
  });
}

function whenText(r: RankedEvent, timeZone: string): string {
  const d = new Date(r.event.starts_at);
  if (!r.event.starts_at.includes("T") || r.event.all_day === 1) return dayName(r.date);
  const time = d.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
  return `${dayName(r.date)}, ${time.toLowerCase()}`;
}

function facts(r: RankedEvent): string[] {
  const out: string[] = [];
  const where = locationText(r.event);
  if (where) out.push(where);
  if (r.driveMinutes !== null)
    out.push(r.driveMinutes <= 5 ? "right nearby" : `about ${r.driveMinutes} min from home`);
  if (r.event.cost_text) out.push(r.event.cost_text);
  if (r.event.age_text) out.push(r.event.age_text);
  return out;
}

export function composeDigest(input: DigestInput): Digest {
  const { timeZone, boardUrl } = input;
  const who = input.kidName ? ` for ${input.kidName}` : "";
  const textLines: string[] = [];
  const html: string[] = [];
  const link = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
  const item = (r: RankedEvent, lead: string, notes: string[] = []) => {
    const cal = googleCalendarUrl(r.event);
    const open = `${boardUrl}/#/event/${r.event.id}`;
    textLines.push(`- ${lead}${r.event.title}`, `  ${facts(r).join(" · ")}`);
    for (const n of notes) textLines.push(`  ! ${n}`);
    textLines.push(`  Add to Google Calendar: ${cal}`);
    if (r.event.source_url) textLines.push(`  Details: ${r.event.source_url}`);
    html.push(
      `<li style="margin:0 0 14px"><strong>${escapeHtml(lead)}${escapeHtml(r.event.title)}</strong><br>`,
      `<span style="color:#444">${escapeHtml(facts(r).join(" · "))}</span>`,
      ...notes.map((n) => `<br><span style="color:#6b3a12">${escapeHtml(n)}</span>`),
      `<br>${link(cal, "Add to Google Calendar")} · ${link(open, "Open in Outings")}`,
      r.event.source_url ? ` · ${link(r.event.source_url, "Details")}` : "",
      "</li>",
    );
  };
  const section = (title: string) => {
    textLines.push("", title.toUpperCase(), "");
    html.push(
      `<h2 style="font:700 18px Georgia,serif;margin:24px 0 8px">${escapeHtml(title)}</h2>`,
    );
  };

  html.push(
    `<div style="font:15px/1.5 Georgia,serif;color:#1c1a17;max-width:620px">`,
    `<h1 style="font:700 24px Georgia,serif;margin:0 0 4px">Outings${escapeHtml(who)}</h1>`,
    `<p style="margin:0;color:#555">Week of ${escapeHtml(dayName(input.today))}. Every detail comes from the event's own listing.</p>`,
  );
  textLines.push(
    `Outings${who}: week of ${dayName(input.today)}`,
    "Every detail comes from the event's own listing.",
  );

  section("This weekend");
  for (const day of input.plan) {
    const wx = day.weather
      ? ` (${day.weather.forecast}${day.weather.high !== null ? `, high ${day.weather.high}°${day.weather.unit ?? ""}` : ""})`
      : "";
    textLines.push(`${dayName(day.date)}${wx}`);
    html.push(
      `<h3 style="font:700 15px Georgia,serif;margin:12px 0 6px">${escapeHtml(dayName(day.date) + wx)}</h3><ul style="padding-left:18px">`,
    );
    if (day.stops.length === 0 && day.anyTime.length === 0) {
      textLines.push("- Nothing on the board yet.");
      html.push("<li>Nothing on the board yet.</li>");
    }
    day.stops.forEach((s, i) => {
      const leave =
        s.leaveBy !== null && s.driveFromPrevious ? ` (leave by ${clock(s.leaveBy)})` : "";
      const notes =
        i > 0 && s.driveFromPrevious !== null
          ? [`About ${s.driveFromPrevious} min drive from the stop before`, ...s.warnings]
          : s.warnings;
      item(s.ranked, `${s.start !== null ? clock(s.start) : ""}${leave}: `, notes);
    });
    for (const r of day.anyTime) item(r, "Any time: ");
    if (day.rainPlan.length > 0) {
      textLines.push("  Rain plan, indoors:");
      html.push(`<li style="list-style:none;margin-left:-18px"><em>Rain plan, indoors:</em></li>`);
      for (const r of day.rainPlan) item(r, `${whenText(r, timeZone)}: `);
    }
    html.push("</ul>");
  }

  if (input.radar.length > 0) {
    section("Book ahead");
    html.push(`<ul style="padding-left:18px">`);
    for (const x of input.radar) {
      const lead =
        x.kind === "opens"
          ? `Registration opens ${dayName(x.when)}: `
          : `${whenText(x.ranked, timeZone)}, book now: `;
      const more = x.moreDates.length ? [`Also on ${x.moreDates.map(dayName).join(", ")}`] : [];
      item(x.ranked, lead, more);
    }
    html.push("</ul>");
  }

  section("Best picks, next two weeks");
  html.push(`<ul style="padding-left:18px">`);
  if (input.picks.length === 0) {
    textLines.push("- Nothing recommended yet.");
    html.push("<li>Nothing recommended yet.</li>");
  }
  for (const r of input.picks) item(r, `${whenText(r, timeZone)}: `);
  html.push(
    "</ul>",
    `<p style="color:#777;font-size:13px">Sent by Outings on your own PC.</p></div>`,
  );

  const planEvents = input.plan.flatMap((d) => d.stops.map((s) => s.ranked.event));
  const count = input.plan.reduce((n, d) => n + d.stops.length, 0);
  return {
    subject: `Outings${who}: ${count ? `${count} weekend pick${count === 1 ? "" : "s"}` : "this week"}${input.radar.length ? `, ${input.radar.length} to book` : ""}`,
    text: `${textLines.join("\n")}\n`,
    html: html.join("\n"),
    ics: planEvents.length ? toIcs(planEvents) : null,
  };
}
