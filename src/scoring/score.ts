import type { Kid } from "../config/schema.ts";
import { words } from "./text.ts";

export type AgeFit = "match" | "almost" | "unknown" | "too_young" | "too_old";

/** Whole months from birthdate to the given day (YYYY-MM-DD). */
export function ageInMonths(birthdate: string, onDate: string): number {
  const [by, bm, bd] = birthdate.split("-").map(Number) as [number, number, number];
  const [y, m, d] = onDate.split("-").map(Number) as [number, number, number];
  let months = (y - by) * 12 + (m - bm);
  if (d < bd) months--;
  return months;
}

/** How a child of ageMonths fits an event's range. "almost" is within 3 months of the range. */
export function ageFit(
  ageMonths: number,
  min: number | null,
  max: number | null,
  slackMonths = 3,
): AgeFit {
  if (min === null && max === null) return "unknown";
  if (min !== null && ageMonths < min)
    return ageMonths >= min - slackMonths ? "almost" : "too_young";
  if (max !== null && ageMonths > max) return ageMonths <= max + slackMonths ? "almost" : "too_old";
  return "match";
}

/** Minutes since local midnight for an ISO instant. */
function localMinutes(iso: string, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return get("hour") * 60 + get("minute");
}

function hhmmToMinutes(text: string): number {
  const [h, m] = text.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** Events with no end time are assumed to last this long for nap and planning checks. */
export const ASSUMED_DURATION_MIN = 60;

/**
 * True when leaving for the event, being there, and getting home overlaps the nap window.
 * Date only events can't be judged and return false.
 */
export function napConflict(
  event: { starts_at: string; ends_at: string | null },
  nap: Kid["nap"],
  driveMinutes: number | null,
  timeZone: string,
): boolean {
  if (!nap || !event.starts_at.includes("T")) return false;
  const drive = driveMinutes ?? 0;
  const start = localMinutes(event.starts_at, timeZone) - drive;
  const endIso = event.ends_at?.includes("T") ? event.ends_at : null;
  const lengthMin = endIso
    ? Math.max(0, (Date.parse(endIso) - Date.parse(event.starts_at)) / 60_000)
    : ASSUMED_DURATION_MIN;
  // Multi day spans (a 6 week show run) are not one long outing.
  const end = start + drive + Math.min(lengthMin, 8 * 60) + drive;
  const napStart = hhmmToMinutes(nap.start);
  const napEnd = hhmmToMinutes(nap.end);
  return start < napEnd && end > napStart;
}

/**
 * Score needed to be worth a drive of this many minutes. Close events can be decent; 45 to 60
 * minute drives must score very high. Beyond the family's max, nothing is worth it.
 */
/** Above any possible score: beyond the family's max drive nothing makes the cut. */
export const OUT_OF_RANGE = 101;

export function requiredScore(driveMinutes: number, maxMinutes: number): number {
  if (driveMinutes > maxMinutes) return OUT_OF_RANGE;
  const points: [number, number][] = [
    [0, 45],
    [15, 45],
    [30, 60],
    [45, 80],
    [60, 92],
    // Past an hour only a one-of-a-kind outing is worth it: 97 and up.
    [61, 97],
    [120, 99],
  ];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1] as [number, number];
    const [x1, y1] = points[i] as [number, number];
    if (driveMinutes <= x1) return Math.round(y0 + ((driveMinutes - x0) / (x1 - x0)) * (y1 - y0));
  }
  return 99;
}

/** Score needed when the distance is unknown: a middling bar, and the list says so. */
export const UNKNOWN_DISTANCE_REQUIRED = 50;

const KID_WORDS = new Set(
  "storytime story stories toddler toddlers kids kid children child family families baby babies preschool prek playgroup play lego puppet puppets craft crafts music sing singalong dance sensory museum science stem steam farm animals animal zoo santa parade carousel train trains splash nature hike storybook nutcracker frozen magic".split(
    " ",
  ),
);
const ADULT_WORDS = new Set(
  "wine beer brewery cocktail cocktails bar pub gala medicare trustees board seminar lecture estate dinner theater auction tasting 21 investing retirement".split(
    " ",
  ),
);

export interface ScoreInput {
  title: string;
  description: string | null;
  cost_type: string | null;
  cost_amount_cents: number | null;
  age_text: string | null;
  ageFit: AgeFit;
  napConflict: boolean;
}

export interface ScoreResult {
  score: number;
  reasons: string[];
}

/**
 * Appeal for this kid, 0 to 100, before distance. Simple and explainable on purpose: every point
 * comes with a reason the UI can show.
 */
export function appealScore(input: ScoreInput): ScoreResult {
  const reasons: string[] = [];
  let score = 40;
  const add = (points: number, reason: string) => {
    score += points;
    reasons.push(`${points > 0 ? "+" : ""}${points} ${reason}`);
  };

  switch (input.ageFit) {
    case "match":
      add(input.age_text ? 30 : 18, input.age_text ? "right age" : "right age group (by category)");
      break;
    case "almost":
      add(10, "almost the right age");
      break;
    case "unknown":
      add(5, "no age given");
      break;
    default:
      add(-60, "wrong age");
  }

  const titleWords = new Set(words(input.title));
  const bodyWords = new Set(words(input.description ?? ""));
  const kidHits = [...KID_WORDS].filter((w) => titleWords.has(w) || bodyWords.has(w)).length;
  if (kidHits > 0) add(Math.min(15, 5 + kidHits * 3), "made for kids");
  const adultHits = [...ADULT_WORDS].filter((w) => titleWords.has(w)).length;
  if (adultHits > 0) add(-30, "sounds like a grown-up event");

  if (input.cost_type === "free") add(10, "free");
  else if (input.cost_type === "with_admission") add(4, "included with admission");
  else if (input.cost_type === "amount" && input.cost_amount_cents !== null) {
    if (input.cost_amount_cents <= 1500) add(2, "low cost");
    else if (input.cost_amount_cents > 4000) add(-10, "pricey");
  }

  if (input.napConflict) add(-40, "during nap");
  return { score: Math.max(0, Math.min(100, Math.round(score))), reasons };
}

/** Closures listed as events ("Library Closed", "Museum Closed for New Year's Day"). */
export function isClosure(title: string): boolean {
  return /\bclosed\b/i.test(title) && !/\bclosed captioning\b/i.test(title);
}

/** Local start date of an event ("2026-12-09"). */
export function eventDate(startsAt: string, timeZone: string): string {
  if (!startsAt.includes("T")) return startsAt;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(startsAt));
}

const BOOKING_WORDS =
  /\b(registration (is )?(required|recommended|needed|encouraged)|pre-?regist\w*|register(ing)? (ahead|online|at|by|here)|tickets?|rsvp|sign[- ]up)\b/i;

/** "No registration is required", "no sign-up needed", "tickets are not required". */
const NO_BOOKING =
  /\b(?:no|without)\s+(?:advance\s+|pre-?)?(?:registration|sign[- ]?ups?|tickets?|rsvps?)(?:\s+(?:is|are))?(?:\s+(?:required|needed|necessary))?|\b(?:registration|sign[- ]?ups?|tickets?|rsvps?)\s+(?:is|are)\s+(?:not|never)\s+(?:required|needed|necessary)|\b(?:registration|sign[- ]?ups?|tickets?|rsvps?)\s+not\s+(?:required|needed|necessary)/gi;

function saysBooking(text: string | null): boolean {
  return BOOKING_WORDS.test((text ?? "").replace(NO_BOOKING, " "));
}

/**
 * True when the source says to book ahead: a registration field, or words like "registration
 * required", "tickets" or "RSVP" in the cost or description. Never assumed otherwise, and
 * "no registration is required" doesn't count.
 */
export function needsBooking(event: {
  registration: string | null;
  cost_text: string | null;
  description: string | null;
}): boolean {
  if (event.registration === "required" || event.registration === "recommended") return true;
  return saysBooking(event.cost_text) || saysBooking(event.description);
}
