import * as cheerio from "cheerio";
import type { EventInput } from "./model.ts";

/** HTML (or text with entities) to plain text with paragraph breaks kept. Empty becomes null. */
export function htmlToText(html: string | null | undefined): string | null {
  if (!html) return null;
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
