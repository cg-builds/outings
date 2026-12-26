/**
 * Reads the ages an event is meant for from the words the source used.
 *
 * Returns the raw phrase (age_text) and a range in months. Upper bounds are inclusive and a stated
 * year covers the whole year: "ages 1-3" is 12 to 47 months, so a child of 3 years 11 months fits.
 * "36 months" is exactly 36. No phrase means nulls: the source didn't say, so neither do we.
 */
export interface AgeInfo {
  age_text: string | null;
  age_min_months: number | null;
  age_max_months: number | null;
}

interface Range {
  min: number;
  max: number | null;
  text: string;
}

const NONE: AgeInfo = { age_text: null, age_min_months: null, age_max_months: null };

const WORDS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
};

const NUM = `(?<![$\\d.])(\\d{1,2}|${Object.keys(WORDS).join("|")})`;
/** Same as NUM without a capture group. */
const NUM_NC = `(?<![$\\d.])(?:\\d{1,2}|${Object.keys(WORDS).join("|")})`;
const UNIT = "(months?|mos?\\.?|years?|yrs?\\.?)";
const DASH = "(?:-|–|—|to|through|thru)";

function num(text: string): number {
  const lower = text.toLowerCase();
  return lower in WORDS ? (WORDS[lower] as number) : Number(lower);
}

function isMonths(unit: string | undefined): boolean {
  return unit !== undefined && /^mo/i.test(unit);
}

/** Lower bound in months for "n <unit>". */
function low(n: number, unit: string | undefined): number {
  return isMonths(unit) ? n : n * 12;
}

/** Inclusive upper bound in months: years cover the whole year, months are exact. */
function high(n: number, unit: string | undefined): number {
  return isMonths(unit) ? n : n * 12 + 11;
}

const GRADE_AGE: Record<string, number> = { "pre-k": 4, prek: 4, k: 5, kindergarten: 5 };

function gradeAge(grade: string): number {
  const g = grade.toLowerCase();
  return g in GRADE_AGE ? (GRADE_AGE[g] as number) : Number(g) + 5;
}

type Matcher = (text: string) => Range[];

/** Every pattern returns all its matches; ranges found in one text are combined. */
const NUMERIC_MATCHERS: Matcher[] = [
  // ages 1-3, ages 9–15 years old, children ages 6 to 11, 18 months - 3 years, birth to 36 months
  (text) => {
    const raw = [
      ...text.matchAll(
        new RegExp(
          `\\b(?:(?:children|kids|for)\\s+)?(?:ages?:?\\s*)?(birth|newborns?|${NUM_NC})\\s*${UNIT}?\\s*${DASH}\\s*${NUM}\\s*${UNIT}?(?:\\s+old)?`,
          "gi",
        ),
      ),
    ];
    // "ages 5–7 and 8–12": a bare range right after an accepted one counts too.
    let lastEnd = -1;
    const accepted = raw.filter((m) => {
      const gap = lastEnd >= 0 ? text.slice(lastEnd, m.index) : null;
      const ok =
        /ages?|month|year|yr|mo|birth|newborn|old/i.test(m[0]) ||
        (gap !== null && /^\s*(?:and|or|,|&)\s*$/i.test(gap));
      if (ok) lastEnd = (m.index ?? 0) + m[0].length;
      return ok;
    });
    return accepted.map((m) => {
      const startsAtBirth = /^birth|^newborn/i.test(m[1] ?? "");
      const unitLow = m[2] ?? m[4];
      const unitHigh = m[4] ?? m[2];
      return {
        min: startsAtBirth ? 0 : low(num(m[1] as string), unitLow),
        max: high(num(m[3] as string), unitHigh),
        text: m[0].trim(),
      };
    });
  },
  // ages 3 and up, ages 4+, Ages: 4+, 4 or older, for ages 8 and older
  (text) =>
    [
      ...text.matchAll(
        new RegExp(
          `\\b(?:ages?:?\\s*)?${NUM}\\s*${UNIT}?\\s*(?:\\+|and up|& up|and older|or older|and above|and over|or over|years? and older|years? and up|years? and over)`,
          "gi",
        ),
      ),
    ]
      .filter((m) => /ages?|older|over|above|years?|yrs?|months?/i.test(m[0]))
      .map((m) => ({ min: low(num(m[1] as string), m[2]), max: null, text: m[0].trim() })),
  // ages 12 and younger, 5 and under, under 5, up to 3 years old, babies through 36 months
  (text) => [
    ...[
      ...text.matchAll(
        new RegExp(
          `\\b(?:ages?:?\\s*)?${NUM}\\s*${UNIT}?\\s*(?:and younger|and under|or younger|or under)`,
          "gi",
        ),
      ),
    ].map((m) => ({ min: 0, max: high(num(m[1] as string), m[2]), text: m[0].trim() })),
    ...[
      ...text.matchAll(new RegExp(`\\bunder\\s+(?:the\\s+age\\s+of\\s+)?${NUM}\\s*${UNIT}?`, "gi")),
    ].map((m) => ({
      min: 0,
      max: low(num(m[1] as string), m[2]) - 1,
      text: m[0].trim(),
    })),
    ...[
      ...text.matchAll(
        new RegExp(
          `\\b(?:up to|through|thru)\\s+${NUM}\\s*${UNIT}(?:\\s+old)?|\\b(?:babies|infants)\\s+(?:through|thru|to|up to)\\s+${NUM}\\s*${UNIT}`,
          "gi",
        ),
      ),
    ].map((m) => {
      const n = m[1] ?? m[3];
      const unit = m[2] ?? m[4];
      return { min: 0, max: high(num(n as string), unit), text: m[0].trim() };
    }),
  ],
  // grades K-2, grades 3-5, entering grades 3–5
  (text) =>
    [
      ...text.matchAll(
        /\bgrades?\s+(pre-?k|k|kindergarten|\d{1,2})\s*(?:-|–|to|through)\s*(\d{1,2})\b/gi,
      ),
    ].map((m) => ({
      min: gradeAge(m[1] as string) * 12,
      max: (gradeAge(m[2] as string) + 1) * 12 + 11,
      text: m[0].trim(),
    })),
  // grades 1 and above, grade 1+, grades 3 and up, kindergarten and up, 2nd grade and up.
  // A grade's lower bound is its youngest age: grade N starts at N + 5 years, K at 5.
  (text) =>
    [
      ...text.matchAll(
        /\b(?:grades?\s+(pre-?k|k|kindergarten|\d{1,2})(?:st|nd|rd|th)?|(pre-?k|kindergarten)|(\d{1,2})(?:st|nd|rd|th)\s+grade(?:rs)?)\s*(?:\+|and up|& up|and above|and older|or above|or higher|and higher)/gi,
      ),
    ].map((m) => ({
      min: gradeAge((m[1] ?? m[2] ?? m[3]) as string) * 12,
      max: null,
      text: m[0].trim(),
    })),
  // 18+, 21+, 18 and over: an adult cutoff needs no "ages" word.
  (text) =>
    [...text.matchAll(/(?<![$\d.])\b(18|21)\s*(?:\+|and over|and older|or older)(?!\d)/gi)].map(
      (m) => ({ min: Number(m[1]) * 12, max: null, text: m[0].trim() }),
    ),
  // Anyone 50 and up, adults 55+, seniors 60 and older, people 65 or over: a grown-up cutoff
  // stated for people rather than "ages". Only 18 and over counts as an adult cutoff here.
  (text) =>
    [
      ...text.matchAll(
        /\b(?:anyone|adults?|people|persons|those|individuals|folks|residents|participants|members|men|women|seniors?)\s+(?:(?:ages?|aged)\s+)?(\d{2})\s*(?:\+|and up|& up|and older|or older|and over|or over|years? and (?:up|older|over)|years? or older)/gi,
      ),
    ]
      .filter((m) => Number(m[1]) >= 18)
      .map((m) => ({ min: Number(m[1]) * 12, max: null, text: m[0].trim() })),
  // Fit 50+, the 55+ crowd, 60 and up: the usual senior cutoffs on their own. Only when nothing
  // like "vendors" or "items" follows, so "50+ vendors" stays a count.
  (text) =>
    [
      ...text.matchAll(
        /(?<![$\d.])\b(50|55|60|62|65)\s*(?:\+|and up|& up)(?=\s*(?:$|[.,;:!?)\]–—-]|adults?\b|crowd\b|community\b|only\b|years?\b|yrs?\b|seniors?\b|club\b|group\b|fitness\b|exercise\b|yoga\b|living\b|welcome\b|are welcome\b|is welcome\b))/gi,
      ),
    ].map((m) => ({ min: Number(m[1]) * 12, max: null, text: m[0].trim() })),
  // all ages, kids of all ages, all-ages
  (text) =>
    [...text.matchAll(/\b(?:(?:kids|guests|children|families)\s+of\s+)?all[\s-]ages\b/gi)].map(
      (m) => ({ min: 0, max: null, text: m[0].trim() }),
    ),
];

/** Senior programs: 50 and up is the youngest cutoff libraries and towns use. */
const SENIOR_MONTHS = 50 * 12;

/**
 * Words that name an age group without numbers. Used only when no numbers are given.
 * titleOnly patterns are too loose for a description, where "$10 seniors" is a price list.
 */
const KEYWORDS: { pattern: RegExp; min: number; max: number | null; titleOnly?: boolean }[] = [
  { pattern: /\b(babies|baby|infants?|lapsit)\b/i, min: 0, max: 17 },
  { pattern: /\btoddlers?\b/i, min: 12, max: 35 },
  { pattern: /\b(pre-?k|preschool(?:ers?)?)\b/i, min: 36, max: 59 },
  {
    pattern: /\belementary(?:[\s-]school)?\s+(?:age|aged|students|kids|children)\b/i,
    min: 60,
    max: 143,
  },
  { pattern: /\bschool[\s-]aged?\s+(?:kids|children)\b/i, min: 60, max: 155 },
  { pattern: /\bmiddle[\s-]school(?:ers?)?\b/i, min: 132, max: 179 },
  { pattern: /\bhigh[\s-]school(?:ers?)?\b/i, min: 168, max: 227 },
  { pattern: /\b(tweens?)\b/i, min: 108, max: 155 },
  { pattern: /\b(teens?|teenagers?)\b/i, min: 156, max: 227 },
  { pattern: /\badults?\s+(only|book club|program|class|workshop)\b/i, min: 216, max: null },
  { pattern: /\b(?:for|just for)\s+adults\b/i, min: 216, max: null },
  { pattern: /^adult\b/i, min: 216, max: null },
  // Senior Exercise, Seniors Lunch, Senior Center Bingo (but not high school seniors).
  {
    pattern: /(?<!high[\s-]school\s)\bseniors?\b(?!\s+(?:night|year|photos?|portraits?|class of|prom|dogs?|pets?)\b)/i,
    min: SENIOR_MONTHS,
    max: null,
    titleOnly: true,
  },
  { pattern: /\bsenior\s+(?:citizens?|adults?)\b/i, min: SENIOR_MONTHS, max: null },
  { pattern: /\bolder\s+adults?\b/i, min: SENIOR_MONTHS, max: null },
  { pattern: /\b(?:retirees|aarp)\b/i, min: SENIOR_MONTHS, max: null },
  // a group of energetic Seniors, a program for local seniors, open to all seniors
  {
    pattern:
      /\b(?:for|of|to|calling all|attention)\s+(?:(?:our|all|local|active|independent|energetic|area|community)\s+){0,3}seniors\b/i,
    min: SENIOR_MONTHS,
    max: null,
  },
  { pattern: /\b(?:grown[\s-]?ups|adults)\s+only\b/i, min: 216, max: null },
];

/** Library style categories, the coarsest signal. */
const CATEGORY_RANGES: Record<string, { min: number; max: number | null }> = {
  children: { min: 0, max: 155 },
  kids: { min: 0, max: 155 },
  teen: { min: 156, max: 227 },
  teens: { min: 156, max: 227 },
  adult: { min: 216, max: null },
  adults: { min: 216, max: null },
  board: { min: 216, max: null },
  senior: { min: SENIOR_MONTHS, max: null },
  seniors: { min: SENIOR_MONTHS, max: null },
  "older adults": { min: SENIOR_MONTHS, max: null },
};

function combine(ranges: Range[]): AgeInfo {
  const unique = ranges.filter((r, i) => ranges.findIndex((o) => o.text === r.text) === i);
  return {
    age_text: unique.map((r) => r.text).join("; "),
    age_min_months: Math.min(...unique.map((r) => r.min)),
    age_max_months: unique.some((r) => r.max === null)
      ? null
      : Math.max(...unique.map((r) => r.max as number)),
  };
}

function numericRanges(text: string): Range[] {
  const all = NUMERIC_MATCHERS.flatMap((m) => m(text));
  // Drop matches contained in a longer match ("ages 1-3" inside "children ages 1-3").
  return all.filter(
    (r) => !all.some((o) => o !== r && o.text.length > r.text.length && o.text.includes(r.text)),
  );
}

function keywordRange(text: string, isTitle: boolean): Range | null {
  for (const k of KEYWORDS) {
    if (k.titleOnly && !isTitle) continue;
    const m = text.match(k.pattern);
    if (m) return { min: k.min, max: k.max, text: m[0] };
  }
  return null;
}

/**
 * Title first, then description, then categories. Numbers beat age words, words beat categories.
 * Category ranges leave age_text null, because no phrase in the source said them.
 */
export function extractAge(
  title: string,
  description: string | null,
  categories: string[] = [],
): AgeInfo {
  for (const text of [title, description ?? ""]) {
    const ranges = numericRanges(text);
    if (ranges.length > 0) return combine(ranges);
  }
  for (const [text, isTitle] of [
    [title, true],
    [description ?? "", false],
  ] as const) {
    const range = keywordRange(text, isTitle);
    if (range) return combine([range]);
  }
  const known = categories
    .map((c) => CATEGORY_RANGES[c.trim().toLowerCase()])
    .filter((r): r is { min: number; max: number | null } => r !== undefined);
  if (known.length > 0) {
    return {
      age_text: null,
      age_min_months: Math.min(...known.map((r) => r.min)),
      age_max_months: known.some((r) => r.max === null)
        ? null
        : Math.max(...known.map((r) => r.max as number)),
    };
  }
  return NONE;
}
