import { words } from "../scoring/text.ts";
import type { EventInput } from "./model.ts";

/**
 * Words that on their own say an event is meant for children. Kept narrower than the scoring
 * words: "music" or "museum" alone don't make a regional tourism listing a kids' event.
 */
const KID_WORDS = new Set(
  (
    "storytime storytimes toddler toddlers kids kid children child childrens family families " +
    "baby babies preschool preschooler preschoolers prek playgroup playdate tots tot youth " +
    "junior juniors santa puppet puppets lego legos storybook sensory homeschool scouts " +
    "naturalists grades kindergarten parent parents caregiver caregivers"
  ).split(" "),
);

/** Two word phrases, matched on the joined word list. */
const KID_PHRASES = ["story time", "all ages", "pre k", "mommy and me", "daddy and me"];

/** Words in a title that mean grown-ups only, whatever else it says. */
const ADULT_ONLY = new Set(
  "wine beer brewery cocktail cocktails gala medicare tasting retirement bourbon whiskey senior seniors retirees aarp".split(
    " ",
  ),
);

const ADULT_AGE_MONTHS = 18 * 12;
const KID_AGE_MONTHS = 13 * 12;

/**
 * True when a listing looks meant for kids: an age range that reaches children, a kid word in the
 * title, description or categories, or "ages 3-5" style text. Used by sources with kid_filter to
 * pick family events out of a whole region's calendar.
 */
export function looksKidFriendly(
  e: Pick<
    EventInput,
    "title" | "description" | "categories" | "age_min_months" | "age_max_months" | "age_text"
  >,
): boolean {
  const titleWords = words(e.title);
  if (titleWords.some((w) => ADULT_ONLY.has(w)) || /\b21\s*\+/.test(e.title)) return false;
  if (e.age_min_months !== null && e.age_min_months >= ADULT_AGE_MONTHS) return false;
  if (e.age_max_months !== null && e.age_max_months < ADULT_AGE_MONTHS) return true;
  if (e.age_min_months !== null && e.age_min_months < KID_AGE_MONTHS) return true;

  const all = [...titleWords, ...words(e.description ?? ""), ...e.categories.flatMap(words)];
  if (all.some((w) => KID_WORDS.has(w))) return true;
  const joined = ` ${all.join(" ")} `;
  if (KID_PHRASES.some((p) => joined.includes(` ${p} `))) return true;
  return /\bages?\s+\d{1,2}\s*(?:-|to|and|\+)/i.test(`${e.title} ${e.description ?? ""}`);
}
