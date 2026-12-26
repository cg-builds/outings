import { describe, expect, it } from "vitest";
import { extractAge } from "../src/events/age.ts";

type Row = [text: string, min: number | null, max: number | null, ageText?: string | null];

// Real phrasings from the three sources, plus the brief's examples.
const descriptions: Row[] = [
  ["Storytime for preschoolers, ages 3 and up. Stories, crafts.", 36, null, "ages 3 and up"],
  ["children ages 1-3 and their caregivers explore music", 12, 47, "children ages 1-3"],
  ["children ages 1–3 and their caregivers", 12, 47],
  ["For ages 0–12", 0, 155, "For ages 0–12"],
  ["Specially designed for children ages 0–5 and their caregivers", 0, 71],
  ["intended for families with children ages 0 – 12", 0, 155],
  ["early walkers and toddlers (children ages 1 – 5 years old) and their parent", 12, 71],
  ["Ages: 4+ (must be 4 or older to be admitted)", 48, null],
  ["For ages 5 and up", 60, null],
  ["Appropriate for ages 8 and older", 96, null],
  ["Perfect for ages 4 and up, and all those who are young at heart", 48, null],
  ["Children ages 6 to 11 become detectives", 72, 143],
  ["Participants (ages 9–15 years old) work alongside Chef", 108, 191],
  ["Program lessons are designed for children ages 5–7 and 8–12", 60, 155],
  ["for families with children ages 12 and younger", 0, 155],
  ["appropriate for seasoned walkers up to three years old", 0, 47],
  ["An early literacy program for babies through 36 months, featuring stories", 0, 36],
  ["for children entering grades 3-5 is all about engineering", 96, 143],
  ["for children entering grades K-2 is all about physics", 60, 107],
  ["activities for kids of all ages and refreshments", 0, null, "kids of all ages"],
  ["An all-ages Super Smash Bros tournament", 0, null],
  ["Babies 6 months to 2 years with a caregiver", 6, 35],
  ["birth to 36 months", 0, 36],
  ["18 months - 3 years", 18, 47],
  ["For kids under 5", 0, 59],
  ["Kids 5 and under get in free", 0, 71],
  ["Ages 3-5 years", 36, 71],
];

const noAge: string[] = [
  "Bring the whole family for a winter celebration",
  "The shop will run Oct. 22–Dec. 16, 2026. Open 10 a.m.–5 p.m.",
  "Tickets $10+ at the door, 50+ vendors",
  "Meets the 2nd Tuesday of Each Month @3pm in the Library Annex",
  "Are you 65 or turning 65 in the next year or two? Already on Medicare?",
  "Dinner Theater at Curry Estate (2 Shows, 1-3 pm)",
  "all children must be accompanied by an adult",
];

describe("extractAge from descriptions", () => {
  it.each(descriptions)("%s", (text, min, max, ageText) => {
    const age = extractAge("Untitled", text);
    expect([age.age_min_months, age.age_max_months]).toEqual([min, max]);
    if (ageText !== undefined) expect(age.age_text).toBe(ageText);
    expect(age.age_text).not.toBeNull();
  });

  it.each(noAge)("finds no age in: %s", (text) => {
    expect(extractAge("Untitled", text)).toEqual({
      age_text: null,
      age_min_months: null,
      age_max_months: null,
    });
  });
});

describe("extractAge priorities", () => {
  it("prefers numbers in the title over the description", () => {
    const age = extractAge("Junior Chefs Cooking Class (Ages 9-15)", "for ages 5 and up");
    expect(age).toEqual({ age_text: "Ages 9-15", age_min_months: 108, age_max_months: 191 });
  });

  it("uses numbers in the description before age words in the title", () => {
    const age = extractAge(
      "Toddler & Me: Learning Lab",
      "toddlers (children ages 1 – 5 years old)",
    );
    expect([age.age_min_months, age.age_max_months]).toEqual([12, 71]);
  });

  it("falls back to age words", () => {
    expect(extractAge("Pre-K Storytime", "Stories and songs")).toEqual({
      age_text: "Pre-K",
      age_min_months: 36,
      age_max_months: 59,
    });
    expect(extractAge("Wellness Wednesday: Toddler & Me Yoga", null)).toMatchObject({
      age_min_months: 12,
      age_max_months: 35,
    });
    expect(extractAge("Adult Book Club Meeting", "We discuss books")).toMatchObject({
      age_min_months: 216,
      age_max_months: null,
    });
  });

  it("uses categories last, with no age_text because no phrase said it", () => {
    expect(extractAge("Gingerbread House Craft", "Make a house", ["Children"])).toEqual({
      age_text: null,
      age_min_months: 0,
      age_max_months: 155,
    });
    expect(extractAge("Chess Club", null, ["Community", "Adult", "Children", "Teen"])).toEqual({
      age_text: null,
      age_min_months: 0,
      age_max_months: null,
    });
    expect(extractAge("Medicare talk", null, ["Adult"])).toMatchObject({ age_min_months: 216 });
    expect(extractAge("Holiday Party", null, ["General"])).toMatchObject({ age_min_months: null });
  });
});

describe("ages and grades written in the listing text", () => {
  const rows: Row[] = [
    ["Suitable for grades 1 and above.", 72, null, "grades 1 and above"],
    ["Open to grade 1+ readers", 72, null, "grade 1+"],
    ["For grades K-2", 60, 107, "grades K-2"],
    ["Kindergarten and up welcome", 60, null, "Kindergarten and up"],
    ["2nd grade and up", 84, null, "2nd grade and up"],
    ["Ages 5+", 60, null, "Ages 5+"],
    ["Kids 5 and older", 60, null, "5 and older"],
    ["ages 8 and above", 96, null, "ages 8 and above"],
    ["A night for teens", 156, 227, "teens"],
    ["Adults only, please", 216, null, "Adults only"],
    ["Cash bar, 18+", 216, null, "18+"],
    ["21+ with ID", 252, null, "21+"],
    ["Tweens craft hour", 108, 155, "Tweens"],
    ["Middle school book club", 132, 179, "Middle school"],
    ["For high schoolers", 168, 227, "high schoolers"],
    ["A talk for adults", 216, null, "for adults"],
  ];
  it.each(rows)("%s", (text, min, max, ageText) => {
    expect(extractAge("Event", text)).toEqual({
      age_text: ageText,
      age_min_months: min,
      age_max_months: max,
    });
  });

  it("doesn't read prices, years or route numbers as ages", () => {
    expect(extractAge("Event", "Tickets $18+ fees").age_text).toBeNull();
    expect(extractAge("Event", "Since 2018, open to all").age_text).toBeNull();
  });

  it("the Gingerbread House Craft listing: the description's grade beats the Children category", () => {
    const age = extractAge(
      "Gingerbread House Craft",
      "Decorate your own holiday cookie house! All supplies will be provided. Suitable for grades 1 and above. Registration is required! Sign up here.",
      ["Children"],
    );
    expect(age).toEqual({
      age_text: "grades 1 and above",
      age_min_months: 72,
      age_max_months: null,
    });
  });
});

describe("grown-up and senior programs", () => {
  it.each([
    // Pleasant Valley Free Library, Dec 29 2026: both scored 45 with no age before.
    [
      "Senior Exercise",
      "Join this group of energetic Seniors as they do low impact exercise. Anyone 50 and up is welcome to join; no sign-up is required!",
      600,
    ],
    [
      "Brain Games",
      "Brain Games is a volunteer-run program for local independent senior adults. Activities include puzzles, memory building activities, and connecting with other seniors. No registration is required.",
      600,
    ],
    ["Chair Yoga", "Gentle stretching for older adults.", 600],
    ["Fit 50+", null, 600],
    ["Tech Help", "Open to adults 55 and older.", 660],
    ["Seniors Lunch Bunch", null, 600],
    ["Movie Night", "Grown-ups only, sorry kids.", 216],
  ])("%s is not for kids", (title, description, min) => {
    const age = extractAge(title, description, []);
    expect(age.age_min_months).toBe(min);
    expect(age.age_max_months).toBeNull();
  });

  it("reads a Seniors category", () => {
    expect(extractAge("Coffee Hour", null, ["Seniors"]).age_min_months).toBe(600);
  });

  it.each([
    ["Family Concert", "$12 adults; $10 seniors; free for kids", null],
    ["Craft Fair", "Tickets $10+ at the door, 50+ vendors", null],
    ["High School Seniors Art Show", null, 168],
    ["Toddler Time", "Toddlers and their grandparents or senior friends welcome", 12],
  ])("%s keeps its kid reading", (title, description, min) => {
    expect(extractAge(title, description, []).age_min_months).toBe(min);
  });
});

