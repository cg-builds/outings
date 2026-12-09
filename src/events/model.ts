import { z } from "zod";

const isoInstant = z.iso.datetime({ offset: false });
const isoDate = z.iso.date();
const triState = z.boolean().nullable();

/**
 * One occurrence of an event, as an adapter hands it to sync. Every adapter's output is checked
 * against this before it touches the database. Null means the source didn't say.
 */
export const eventInputSchema = z
  .object({
    source_event_key: z.string().min(1),
    series_key: z.string().min(1).nullable(),
    title: z.string().min(1),
    description: z.string().nullable(),
    image_url: z.url().nullable(),
    categories: z.array(z.string()),
    starts_at: z.union([isoInstant, isoDate]),
    ends_at: z.union([isoInstant, isoDate]).nullable(),
    all_day: triState,
    timezone: z.string().nullable(),
    recurrence_rule: z.string().nullable(),
    status: z.enum(["scheduled", "cancelled"]),
    venue_name: z.string().nullable(),
    address: z.string().nullable(),
    town: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    cost_type: z.enum(["free", "amount", "with_admission"]).nullable(),
    cost_amount_cents: z.number().int().nonnegative().nullable(),
    cost_text: z.string().nullable(),
    age_min_months: z.number().int().nonnegative().nullable(),
    age_max_months: z.number().int().nonnegative().nullable(),
    age_text: z.string().nullable(),
    registration: z.enum(["none", "recommended", "required"]).nullable(),
    registration_opens_at: z.string().nullable(),
    registration_url: z.url().nullable(),
    indoor_outdoor: z.enum(["indoor", "outdoor", "both"]).nullable(),
    stroller_ok: triState,
    restrooms: triState,
    caregiver_must_stay: triState,
    duration_minutes: z.number().int().positive().nullable(),
    source_url: z.url().nullable(),
    extraction_method: z.enum(["feed", "html", "llm"]),
  })
  .strict();

export type EventInput = z.infer<typeof eventInputSchema>;

/** Every optional field set to null, so adapters only fill what their source says. */
export function blankEvent(
  required: Pick<EventInput, "source_event_key" | "title" | "starts_at" | "extraction_method">,
): EventInput {
  return {
    series_key: null,
    description: null,
    image_url: null,
    categories: [],
    ends_at: null,
    all_day: null,
    timezone: null,
    recurrence_rule: null,
    status: "scheduled",
    venue_name: null,
    address: null,
    town: null,
    lat: null,
    lng: null,
    cost_type: null,
    cost_amount_cents: null,
    cost_text: null,
    age_min_months: null,
    age_max_months: null,
    age_text: null,
    registration: null,
    registration_opens_at: null,
    registration_url: null,
    indoor_outdoor: null,
    stroller_ok: null,
    restrooms: null,
    caregiver_must_stay: null,
    duration_minutes: null,
    source_url: null,
    ...required,
  };
}
