import * as cheerio from "cheerio";
import { extractEvents } from "../llm/extract.ts";
import { toEventInput } from "../llm/to-event.ts";
import { type Adapter, applyDefaultVenue } from "./types.ts";

/**
 * Any event page with no feed: fetched politely, reduced to its readable text, and read by the
 * local LLM. Every field is checked against the page text before it is kept.
 */

/** The page's readable text: main content when marked, without menus, scripts and footers. */
export function pageText(html: string): string {
  const $ = cheerio.load(html);
  $("script,style,noscript,svg,nav,header,footer,form,iframe").remove();
  $("br").replaceWith("\n");
  $("p,div,li,h1,h2,h3,h4,tr,section,article").append("\n");
  const main = $("main").first().length
    ? $("main").first()
    : $("article").first().length
      ? $("article").first()
      : $("body");
  return main
    .text()
    .replace(/[ \t ]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

export const llmPageAdapter: Adapter = async (ctx) => {
  if (!ctx.llm) throw new Error("llm-page sources need the local LLM (settings.llm)");
  const result = await ctx.fetcher.get(ctx.source.url, { accept: "text/html" });
  const text = pageText(result.body);
  const r = await extractEvents(ctx.llm, text, {
    model: ctx.settings.llm.model,
    today: ctx.fromDate,
  });
  if (r.error) throw new Error(`the LLM couldn't read the page: ${r.error}`);
  const notes = r.dropped.length > 0 ? [`cleared ${r.dropped.length} unsupported fields`] : [];
  const events = r.events
    .map((e) =>
      toEventInput(e, {
        origin: ctx.source.url,
        timeZone: ctx.settings.timezone,
        sourceUrl: ctx.source.url,
        text,
      }),
    )
    .filter(
      (e) =>
        e !== null &&
        e.starts_at.slice(0, 10) >= ctx.fromDate &&
        e.starts_at.slice(0, 10) <= ctx.toDate,
    )
    .map((e) => applyDefaultVenue(e as NonNullable<typeof e>, ctx.source));
  return { events, httpStatus: result.status, notes };
};
