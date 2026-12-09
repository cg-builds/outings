import type { Settings, SourceConfig } from "../config/schema.ts";
import type { EventInput } from "../events/model.ts";
import type { Fetcher } from "../fetch/polite.ts";
import type { LlmClient } from "../llm/ollama.ts";

export interface AdapterContext {
  source: SourceConfig;
  settings: Settings;
  fetcher: Fetcher;
  now: Date;
  /** First date to collect, in the settings timezone ("2026-12-09"). */
  fromDate: string;
  /** Last date to collect, inclusive. */
  toDate: string;
  /** Local LLM, for sources without structured data. */
  llm?: LlmClient;
  /** Reads a saved secret (an app password) by name; null when none is saved. */
  secret?: (name: string) => string | null;
}

export interface AdapterOutput {
  /** Events as the adapter read them; sync validates each one. */
  events: unknown[];
  /** HTTP status of the main request, for the health log. */
  httpStatus: number | null;
  /** Problems that did not stop the source, such as one detail page failing. */
  notes: string[];
}

export type Adapter = (ctx: AdapterContext) => Promise<AdapterOutput>;

/** Fills venue fields from the source's default venue when the event names none. */
export function applyDefaultVenue(event: EventInput, source: SourceConfig): EventInput {
  const venue = source.default_venue;
  if (!venue || event.venue_name || event.address) return event;
  return {
    ...event,
    venue_name: venue.name,
    address: venue.address,
    town: event.town ?? venue.town,
  };
}

/** Case insensitive "has at least one wanted category"; no filter keeps everything. */
export function matchesCategories(categories: string[], wanted: string[] | undefined): boolean {
  if (!wanted || wanted.length === 0) return true;
  const have = new Set(categories.map((c) => c.trim().toLowerCase()));
  return wanted.some((w) => have.has(w.trim().toLowerCase()));
}
