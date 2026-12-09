import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isMap, isSeq, parseDocument, stringify } from "yaml";
import { z } from "zod";
import { ConfigError, describeIssues, parseSourcesYaml } from "./load.ts";
import { type SourceConfig, sourceSchema } from "./schema.ts";

/**
 * Source packs: a family shares the public calendars they follow as one small YAML file, and
 * another family imports it. Packs carry only public web sources. Newsletter sources (a mail
 * account) never leave the PC, and importing never overwrites a source the family already has.
 */

export const PACK_VERSION = 1;

/** Adapters that read public web pages; anything tied to an account stays out of packs. */
const SHAREABLE = new Set(["ics", "tec-rest", "dutchess", "llm-page"]);

export const packSchema = z
  .object({
    outings_pack: z.literal(PACK_VERSION),
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).nullable().default(null),
    /** Where the sources are, in words: "Dutchess County, NY". */
    area: z.string().trim().max(80).nullable().default(null),
    sources: z.array(sourceSchema).min(1).max(100),
  })
  .strict();

export type Pack = z.infer<typeof packSchema>;

/** Only the fields a source needs; defaults are left out so the pack stays short. */
function shareable(s: SourceConfig): Record<string, unknown> {
  const out: Record<string, unknown> = { id: s.id, name: s.name, adapter: s.adapter, url: s.url };
  if (!s.enabled) out.enabled = false;
  if (s.categories) out.categories = s.categories;
  if (s.month_params) out.month_params = true;
  if (s.category_id !== undefined) out.category_id = s.category_id;
  if (s.default_venue) out.default_venue = s.default_venue;
  if (s.venue_setting) out.venue_setting = s.venue_setting;
  return out;
}

export function exportPack(
  sources: SourceConfig[],
  meta: { name: string; description?: string | null; area?: string | null },
): { text: string; included: number; skipped: string[] } {
  const keep = sources.filter((s) => SHAREABLE.has(s.adapter));
  const skipped = sources.filter((s) => !SHAREABLE.has(s.adapter)).map((s) => s.id);
  if (!keep.length) throw new ConfigError("There are no public web sources to share.");
  const pack = {
    outings_pack: PACK_VERSION,
    name: meta.name,
    description: meta.description ?? null,
    area: meta.area ?? null,
    sources: keep.map(shareable),
  };
  // Validate what we write, so a pack we make always imports.
  packSchema.parse(pack);
  const header =
    "# Outings source pack: public event calendars, shared between families.\n" +
    "# Import with: npm run pack -- import <this file>\n";
  return { text: header + stringify(pack), included: keep.length, skipped };
}

export function parsePack(text: string, fileName = "pack"): Pack {
  let data: unknown;
  try {
    data = parseDocument(text).toJS();
  } catch (err) {
    throw new ConfigError(`${fileName} is not valid YAML: ${(err as Error).message}`);
  }
  const result = packSchema.safeParse(data);
  if (!result.success) throw new ConfigError(describeIssues(fileName, result.error));
  const blocked = result.data.sources.filter((s) => !SHAREABLE.has(s.adapter));
  if (blocked.length)
    throw new ConfigError(
      `${fileName} has sources that need an account (${blocked.map((s) => s.id).join(", ")}); packs carry only public web sources.`,
    );
  for (const s of result.data.sources)
    if (!/^https:\/\//.test(s.url))
      throw new ConfigError(`${fileName}: ${s.id} must use an https:// address.`);
  return result.data;
}

export interface ImportPlan {
  add: SourceConfig[];
  /** Already present by id or by address. */
  skip: { id: string; reason: string }[];
}

const sameUrl = (a: string, b: string): boolean =>
  a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

export function planImport(existing: SourceConfig[], pack: Pack): ImportPlan {
  const plan: ImportPlan = { add: [], skip: [] };
  for (const s of pack.sources) {
    const byId = existing.find((e) => e.id === s.id);
    const byUrl = existing.find((e) => sameUrl(e.url, s.url));
    if (byUrl) plan.skip.push({ id: s.id, reason: `you already follow it as ${byUrl.id}` });
    else if (byId) plan.skip.push({ id: s.id, reason: "you have a different source with this id" });
    else plan.add.push(s);
  }
  return plan;
}

/**
 * Appends the plan's new sources to sources.yaml, keeping comments and every existing source,
 * with one backup copy. Imported sources start as the pack has them; the next sync shows each
 * one's health.
 */
export function applyImport(sourcesFile: string, pack: Pack, plan: ImportPlan): void {
  if (!plan.add.length) return;
  const text = existsSync(sourcesFile) ? readFileSync(sourcesFile, "utf8") : "sources: []\n";
  const doc = parseDocument(text);
  if (doc.errors.length || !isMap(doc.contents))
    throw new ConfigError("sources.yaml has a YAML error; fix it by hand first.");
  let list = doc.get("sources", true);
  if (!isSeq(list)) {
    doc.set("sources", doc.createNode([]));
    list = doc.get("sources", true);
  }
  if (!isSeq(list)) throw new ConfigError("sources.yaml: sources should be a list.");
  for (const [i, s] of plan.add.entries()) {
    const node = doc.createNode(shareable(s));
    if (i === 0) node.commentBefore = ` From the pack "${pack.name}"`;
    list.add(node);
  }
  const next = doc.toString();
  parseSourcesYaml(next, "sources.yaml");
  if (existsSync(sourcesFile)) copyFileSync(sourcesFile, `${sourcesFile}.bak`);
  writeFileSync(`${sourcesFile}.tmp`, next);
  renameSync(`${sourcesFile}.tmp`, sourcesFile);
}
