import type { EvalItem } from "./evalset.ts";
import {
  type ExtractedEvent,
  enforceGrounding,
  extractEvents,
  grounded,
  normalizeForMatch,
} from "./extract.ts";
import type { LlmClient } from "./ollama.ts";

export const FIELDS = [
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
] as const;

export type Field = (typeof FIELDS)[number];

const FUZZY: ReadonlySet<Field> = new Set([
  "title",
  "venue_name",
  "address",
  "town",
  "cost_text",
  "age_text",
]);

/** Word overlap F1 between two strings after normalizing case and punctuation. */
export function tokenF1(a: string, b: string): number {
  const x = normalizeForMatch(a).split(" ").filter(Boolean);
  const y = normalizeForMatch(b).split(" ").filter(Boolean);
  if (x.length === 0 || y.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const w of y) counts.set(w, (counts.get(w) ?? 0) + 1);
  let common = 0;
  for (const w of x) {
    const n = counts.get(w) ?? 0;
    if (n > 0) {
      common++;
      counts.set(w, n - 1);
    }
  }
  if (common === 0) return 0;
  const p = common / x.length;
  const r = common / y.length;
  return (2 * p * r) / (p + r);
}

/** "Gingerbread Person Decorating Workshop" for "... Workshop at the Museum": the venue tail dropped. */
export function shortenedTitle(predicted: string, gold: string): boolean {
  const p = normalizeForMatch(predicted);
  return p.split(" ").length >= 3 && `${normalizeForMatch(gold)} `.startsWith(`${p} `);
}

export type Verdict = "right" | "wrong" | "missed" | "invented";

/**
 * right: matches gold (both null counts). missed: gold has a value, the model said null.
 * invented: gold is null (the source didn't say), the model gave a value. wrong: both have values
 * that don't match. Text fields match at word F1 >= 0.7; dates, times and registration exactly.
 */
export function judge(field: Field, predicted: string | null, gold: string | null): Verdict {
  if (gold === null) return predicted === null ? "right" : "invented";
  if (predicted === null) return "missed";
  if (field === "title" && shortenedTitle(predicted, gold)) return "right";
  if (FUZZY.has(field)) return tokenF1(predicted, gold) >= 0.7 ? "right" : "wrong";
  return predicted.trim() === gold.trim() ? "right" : "wrong";
}

/** The predicted event that best matches the gold title. */
export function pickMatch(events: ExtractedEvent[], gold: ExtractedEvent): ExtractedEvent | null {
  let best: ExtractedEvent | null = null;
  let bestScore = -1;
  for (const e of events) {
    const score = tokenF1(e.title, gold.title) + (e.date === gold.date ? 0.5 : 0);
    if (score > bestScore) {
      best = e;
      bestScore = score;
    }
  }
  return best;
}

export interface ItemRun {
  id: string;
  model: string;
  ms: number;
  error: string | null;
  events: ExtractedEvent[];
}

export async function runModel(
  client: LlmClient,
  model: string,
  items: EvalItem[],
  today: string,
  onItem?: (run: ItemRun, index: number) => void,
): Promise<ItemRun[]> {
  const runs: ItemRun[] = [];
  for (const [index, item] of items.entries()) {
    const r = await extractEvents(client, item.text, { model, today, raw: true });
    const run: ItemRun = { id: item.id, model, ms: r.ms, error: r.error, events: r.events };
    runs.push(run);
    onItem?.(run, index);
  }
  return runs;
}

export interface ModelScore {
  model: string;
  /** "raw" is the model alone; "grounded" adds the never-invent check from extract.ts. */
  mode: "raw" | "grounded";
  items: number;
  failed: number;
  perField: Record<Field, number>;
  overall: number;
  invented: number;
  inventedRate: number;
  goldNullSlots: number;
  medianMs: number;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

export function score(items: EvalItem[], runs: ItemRun[], mode: "raw" | "grounded"): ModelScore {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const right = Object.fromEntries(FIELDS.map((f) => [f, 0])) as Record<Field, number>;
  let failed = 0;
  let invented = 0;
  let goldNullSlots = 0;
  for (const item of items) {
    const run = byId.get(item.id);
    let events = run?.events ?? [];
    if (mode === "grounded") {
      events = events
        .filter((e) => e.title.trim() && grounded(e.title, item.text))
        .map((e) => enforceGrounding(e, item.text).event);
    }
    if (!run || run.error) failed++;
    const match = pickMatch(events, item.gold);
    for (const f of FIELDS) {
      const gold = item.gold[f];
      const predicted = match ? match[f] : null;
      if (gold === null) goldNullSlots++;
      const v = match ? judge(f, predicted, gold) : gold === null ? "right" : "missed";
      if (v === "right") right[f]++;
      if (v === "invented") invented++;
    }
  }
  const n = items.length || 1;
  const perField = Object.fromEntries(FIELDS.map((f) => [f, right[f] / n])) as Record<
    Field,
    number
  >;
  const total = FIELDS.reduce((sum, f) => sum + right[f], 0);
  return {
    model: runs[0]?.model ?? "",
    mode,
    items: items.length,
    failed,
    perField,
    overall: total / (n * FIELDS.length),
    invented,
    inventedRate: goldNullSlots ? invented / goldNullSlots : 0,
    goldNullSlots,
    medianMs: median(runs.map((r) => r.ms)),
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function markdownTable(scores: ModelScore[]): string {
  const head = ["Model", "Mode", ...FIELDS, "All fields", "Invented", "Median time"];
  const lines = [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`];
  for (const s of scores) {
    lines.push(
      `| ${[
        s.model,
        s.mode,
        ...FIELDS.map((f) => pct(s.perField[f])),
        pct(s.overall),
        `${pct(s.inventedRate)} (${s.invented})`,
        `${(s.medianMs / 1000).toFixed(1)} s`,
      ].join(" | ")} |`,
    );
  }
  return lines.join("\n");
}
