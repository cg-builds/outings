import { z } from "zod";
import type { LlmClient } from "./ollama.ts";

/**
 * What the model reads out of a messy listing. Verbatim fields must be copied from the text;
 * anything the text doesn't say is null. Ages and cost amounts are parsed later by the same
 * deterministic code the feeds use, so the model never does arithmetic.
 */
export const extractedEventSchema = z.object({
  title: z.string(),
  date: z.string().nullable(),
  start_time: z.string().nullable(),
  end_time: z.string().nullable(),
  venue_name: z.string().nullable(),
  address: z.string().nullable(),
  town: z.string().nullable(),
  cost_text: z.string().nullable(),
  age_text: z.string().nullable(),
  registration: z.enum(["none", "recommended", "required"]).nullable(),
});

export type ExtractedEvent = z.infer<typeof extractedEventSchema>;

export const extractionSchema = z.object({ events: z.array(extractedEventSchema) });

/** JSON schema handed to Ollama's `format`, mirroring the Zod schema above. */
export const EXTRACTION_JSON_SCHEMA = {
  type: "object",
  properties: {
    events: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          date: { type: ["string", "null"], description: "YYYY-MM-DD" },
          start_time: { type: ["string", "null"], description: "24 hour HH:MM" },
          end_time: { type: ["string", "null"], description: "24 hour HH:MM" },
          venue_name: { type: ["string", "null"] },
          address: { type: ["string", "null"] },
          town: { type: ["string", "null"] },
          cost_text: { type: ["string", "null"] },
          age_text: { type: ["string", "null"] },
          registration: {
            type: ["string", "null"],
            enum: ["none", "recommended", "required", null],
          },
        },
        required: [
          "title",
          "date",
          "start_time",
          "end_time",
          "venue_name",
          "address",
          "town",
          "cost_text",
          "age_text",
          "registration",
        ],
      },
    },
  },
  required: ["events"],
} as const;

export function systemPrompt(today: string): string {
  return [
    "You extract events from text for a local events calendar.",
    "Extract every event the text lists, whatever the audience (adults, kids, closures). The app filters later.",
    "Rules:",
    "- Only use facts written in the text. If the text doesn't say something, use null. Never guess.",
    "- title, venue_name, address, town, cost_text and age_text are copied word for word from the text.",
    "- address is the full street address as written: street, town, state and ZIP when given. Not the venue name.",
    '- town is only the town or city name, e.g. "Poughkeepsie", without state or ZIP.',
    "- When a listing gives several dates or sessions, make one entry per date and time it lists.",
    '- cost_text is the phrase about price or admission, e.g. "Free!" or "$12 adults; $10 kids".',
    '- age_text is the phrase about who it is for by age or grade, e.g. "ages 3-5", "toddlers", "all ages".',
    '- registration: "required" or "recommended" only when the text says so; "none" only when the text says no registration is needed; otherwise null.',
    "- date is YYYY-MM-DD. If the year is missing, pick the next such date on or after " +
      `${today}. start_time and end_time are 24 hour HH:MM.`,
    "- If the text holds no event, return an empty list.",
  ].join("\n");
}

/** Lowercase words and digits, for checking that copied text really appears in the source. */
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, "-")
    .replace(/[^a-z0-9$]+/g, " ")
    .trim();
}

/** True when every word of the value appears in the source, in order and close together. */
export function grounded(value: string, source: string): boolean {
  const v = normalizeForMatch(value);
  if (!v) return false;
  const s = ` ${normalizeForMatch(source)} `;
  if (s.includes(` ${v} `)) return true;
  // Allow small changes (a dropped "the", a line break inside an address): 85% of words in order.
  const words = v.split(" ");
  let found = 0;
  let from = 0;
  for (const w of words) {
    const at = s.indexOf(` ${w} `, from);
    if (at >= 0) {
      found++;
      from = at + w.length;
    }
  }
  return found / words.length >= 0.85;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A date counts as grounded when its day number and month (name or number) appear in the text. */
export function dateGrounded(date: string, source: string): boolean {
  const [, m, d] = date.split("-").map(Number) as [number, number, number];
  const s = source.toLowerCase();
  const dayHit = new RegExp(`(^|\\D)0?${d}(st|nd|rd|th)?(\\D|$)`).test(s);
  const month = MONTHS[m - 1] ?? "";
  const monthHit = s.includes(month) || new RegExp(`(^|\\D)0?${m}[/.-]0?${d}(\\D|$)`).test(s);
  return dayHit && monthHit;
}

export interface GroundingReport {
  event: ExtractedEvent;
  /** Fields the model filled but the text doesn't support; they were set to null. */
  dropped: string[];
}

/** Clears every value the source text doesn't back up. The safety net for "never invent". */
export function enforceGrounding(event: ExtractedEvent, source: string): GroundingReport {
  const dropped: string[] = [];
  const out: ExtractedEvent = { ...event };
  for (const field of ["venue_name", "address", "town", "cost_text", "age_text"] as const) {
    const value = out[field];
    if (value !== null && !grounded(value, source)) {
      out[field] = null;
      dropped.push(field);
    }
  }
  if (out.date !== null && (!DATE.test(out.date) || !dateGrounded(out.date, source))) {
    out.date = null;
    dropped.push("date");
  }
  for (const field of ["start_time", "end_time"] as const) {
    const value = out[field];
    if (value !== null && !TIME.test(value)) {
      out[field] = null;
      dropped.push(field);
    }
  }
  return { event: out, dropped };
}

export interface ExtractOptions {
  model: string;
  today: string;
  /** Skip the grounding net, to measure the raw model in the eval. */
  raw?: boolean;
}

export interface ExtractResult {
  events: ExtractedEvent[];
  dropped: string[];
  ms: number;
  error: string | null;
}

/** Long newsletters are cut to keep inside the context window. */
const MAX_CHARS = 12_000;

export async function extractEvents(
  client: LlmClient,
  text: string,
  options: ExtractOptions,
): Promise<ExtractResult> {
  const source = text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text;
  const started = Date.now();
  try {
    const reply = await client.chat({
      model: options.model,
      schema: EXTRACTION_JSON_SCHEMA,
      numCtx: 8192,
      messages: [
        { role: "system", content: systemPrompt(options.today) },
        { role: "user", content: source },
      ],
    });
    const parsed = extractionSchema.safeParse(JSON.parse(reply.content));
    if (!parsed.success) {
      return {
        events: [],
        dropped: [],
        ms: Date.now() - started,
        error: "answer didn't match the schema",
      };
    }
    if (options.raw)
      return { events: parsed.data.events, dropped: [], ms: Date.now() - started, error: null };
    const dropped: string[] = [];
    const events = parsed.data.events
      .filter((e) => e.title.trim() && grounded(e.title, source))
      .map((e) => {
        const r = enforceGrounding(e, source);
        dropped.push(...r.dropped);
        return r.event;
      });
    return { events, dropped, ms: Date.now() - started, error: null };
  } catch (err) {
    return { events: [], dropped: [], ms: Date.now() - started, error: (err as Error).message };
  }
}

export const TRANSCRIBE_PROMPT = [
  "Transcribe every word printed on this flyer, exactly as written, line by line.",
  "Keep dates, times, prices, ages, names and addresses exactly as printed.",
  "Do not summarize, explain, translate or add anything. If a word is unreadable, write [unreadable].",
].join("\n");

export interface FlyerResult extends ExtractResult {
  /** What the vision model read off the flyer; events are grounded against this text. */
  transcript: string;
}

/**
 * Flyer images in two steps: the vision model transcribes the flyer word for word, then the
 * normal extraction reads that transcript, and the grounding net checks every field against it.
 * The transcript is kept as the raw text, so a person can see what the model read.
 */
export async function extractFromImage(
  client: LlmClient,
  imageBase64: string,
  options: ExtractOptions & { visionModel: string },
): Promise<FlyerResult> {
  const started = Date.now();
  let transcript = "";
  try {
    const reply = await client.chat({
      model: options.visionModel,
      numCtx: 8192,
      messages: [{ role: "user", content: TRANSCRIBE_PROMPT, images: [imageBase64] }],
    });
    transcript = reply.content.trim();
  } catch (err) {
    return {
      events: [],
      dropped: [],
      ms: Date.now() - started,
      error: (err as Error).message,
      transcript,
    };
  }
  if (!transcript) {
    return {
      events: [],
      dropped: [],
      ms: Date.now() - started,
      error: "no text read from the image",
      transcript,
    };
  }
  const r = await extractEvents(client, transcript, options);
  return { ...r, ms: Date.now() - started, transcript };
}
