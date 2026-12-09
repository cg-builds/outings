import { createHash } from "node:crypto";
import { extractAge } from "../events/age.ts";
import { blankEvent, type EventInput } from "../events/model.ts";
import { durationMinutes, parseCost } from "../events/text.ts";
import { zonedToUtc } from "../events/time.ts";
import type { ExtractedEvent } from "./extract.ts";

export interface ToEventOptions {
  /** Ties events to where they came from: a message id or a page URL. */
  origin: string;
  timeZone: string;
  sourceUrl: string | null;
  /** The listing text, kept (shortened) as the description so parsing can improve later. */
  text: string;
}

/**
 * Turns a grounded extraction into a stored event. Ages and cost amounts are parsed from the
 * copied phrases by the same code the feeds use. No date means no event: we never guess one.
 */
export function toEventInput(e: ExtractedEvent, options: ToEventOptions): EventInput | null {
  if (!e.date) return null;
  const startsAt = e.start_time ? zonedToUtc(e.date, e.start_time, options.timeZone) : e.date;
  const endsAt =
    e.start_time && e.end_time ? zonedToUtc(e.date, e.end_time, options.timeZone) : null;
  const key = createHash("sha1")
    .update(`${options.origin}|${e.title.toLowerCase()}|${e.date}|${e.start_time ?? ""}`)
    .digest("hex")
    .slice(0, 16);
  const age = e.age_text ? extractAge(e.age_text, null) : null;
  return {
    ...blankEvent({
      source_event_key: key,
      title: e.title,
      starts_at: startsAt,
      extraction_method: "llm",
    }),
    description: options.text.slice(0, 4000),
    ends_at: endsAt && endsAt > startsAt ? endsAt : null,
    timezone: e.start_time ? options.timeZone : null,
    venue_name: e.venue_name,
    address: e.address,
    town: e.town,
    cost_text: e.cost_text,
    ...parseCost(e.cost_text),
    age_min_months: age?.age_min_months ?? null,
    age_max_months: age?.age_max_months ?? null,
    age_text: e.age_text,
    registration: e.registration,
    duration_minutes: endsAt && endsAt > startsAt ? durationMinutes(startsAt, endsAt) : null,
    source_url: options.sourceUrl,
  };
}
