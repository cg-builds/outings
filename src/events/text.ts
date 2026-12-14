import * as cheerio from "cheerio";
import type { EventInput } from "./model.ts";

/** HTML (or text with entities) to plain text with paragraph breaks kept. Empty becomes null. */
/** A named or numeric entity still in the text after one decode ("&nbsp;" from "&amp;nbsp;"). */
const LEFTOVER_ENTITY = /&(?:[a-z][a-z0-9]{1,8}|#\d{1,7}|#x[0-9a-f]{1,6});/i;

export function htmlToText(html: string | null | undefined): string | null {
  if (!html) return null;
  let text = htmlPass(html);
  // Double-escaped sources ("&amp;nbsp;", "&amp;amp;") need more than one decode. Each pass can
  // only shorten the text, and two extra passes cover every feed seen so far.
  for (let i = 0; i < 2 && text !== null && LEFTOVER_ENTITY.test(text); i++) {
    text = htmlPass(text.replace(/</g, "&lt;"));
  }
  return text;
}

function htmlPass(html: string): string | null {
  const $ = cheerio.load(`<div id="root">${html}</div>`);
  $("br").replaceWith("\n");
  $("p, div, li, h1, h2, h3, h4").each((_, el) => {
    $(el).append("\n\n");
  });
  const text = $("#root")
    .text()
    .replace(/ /g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text === "" ? null : text;
}

/**
 * Decodes entities left in a one line field ("Miss Julie&#039;s Room" to "Miss Julie's Room").
 * Text without an entity is only trimmed, so ordinary text never goes through the HTML parser.
 */
export function cleanLine(raw: string | null): string | null {
  if (raw === null) return null;
  const text = LEFTOVER_ENTITY.test(raw) ? decodeTitle(raw) : raw.replace(/\s+/g, " ").trim();
  return text === "" ? null : text;
}

/** The one line fields every adapter fills. Decoded once here so no source can show "&amp;". */
export function cleanEventText<T extends EventTextFields>(e: T): T {
  return {
    ...e,
    title: cleanLine(e.title) ?? e.title,
    venue_name: cleanLine(e.venue_name),
    address: cleanLine(e.address),
    town: cleanLine(e.town),
    cost_text: cleanLine(e.cost_text),
  };
}

type EventTextFields = Pick<EventInput, "title" | "venue_name" | "address" | "town" | "cost_text">;

/** Decodes entities in a one line title ("Toddler &#038; Me" to "Toddler & Me"). */
export function decodeTitle(raw: string): string {
  return (htmlToText(raw) ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Reads cost_type and cost_amount_cents from the raw cost words. Returns nulls when the words
 * are unclear: the raw text is always kept in cost_text, so nothing is lost.
 */
export function parseCost(
  costText: string | null,
): Pick<EventInput, "cost_type" | "cost_amount_cents"> {
  const none = { cost_type: null, cost_amount_cents: null };
  if (!costText) return none;
  const text = costText.toLowerCase();
  const amounts = [...text.matchAll(/\$\s*(\d+(?:\.\d{1,2})?)/g)].map((m) => Number(m[1]));
  if (
    /\badmission\b/.test(text) &&
    /\b(included|with|free with)\b/.test(text) &&
    amounts.length === 0
  ) {
    return { cost_type: "with_admission", cost_amount_cents: null };
  }
  if (/^\s*free\b/.test(text) && amounts.length === 0) {
    return { cost_type: "free", cost_amount_cents: null };
  }
  const distinct = [...new Set(amounts)];
  if (distinct.length === 1 && distinct[0] !== undefined) {
    if (distinct[0] === 0) return { cost_type: "free", cost_amount_cents: null };
    return { cost_type: "amount", cost_amount_cents: Math.round(distinct[0] * 100) };
  }
  return none;
}

/** Minutes between two ISO instants, or null for dates, missing values or non positive spans. */
export function durationMinutes(start: string, end: string | null): number | null {
  if (!end || !start.includes("T") || !end.includes("T")) return null;
  const minutes = Math.round((Date.parse(end) - Date.parse(start)) / 60_000);
  return minutes > 0 ? minutes : null;
}
