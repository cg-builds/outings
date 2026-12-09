import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import type { z } from "zod";
import { type Settings, type SourceConfig, settingsSchema, sourcesFileSchema } from "./schema.ts";

export class ConfigError extends Error {
  override name = "ConfigError";
}

const exampleDir = join(import.meta.dirname, "..", "..", "config");

/** Turns Zod issues into lines a person can act on: "sources.yaml, sources[1].url: ...". */
export function describeIssues(fileName: string, error: z.ZodError): string {
  const lines = error.issues.map((issue) => {
    const where = issue.path
      .map((p, i) => (typeof p === "number" ? `[${p}]` : i === 0 ? String(p) : `.${String(p)}`))
      .join("");
    return `  ${fileName}${where ? `, ${where}` : ""}: ${plain(issue)}`;
  });
  return `There is a problem in ${fileName}:\n${lines.join("\n")}`;
}

function plain(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return issue.input === undefined
        ? "this is required"
        : `expected ${issue.expected}, got ${typeof issue.input}`;
    case "unrecognized_keys":
      return `unknown setting ${issue.keys.map((k) => `"${k}"`).join(", ")} (check the spelling)`;
    case "invalid_value":
      return `must be one of ${issue.values.map((v) => JSON.stringify(v)).join(", ")}`;
    case "invalid_format":
      return issue.format === "url"
        ? "must be a full web address starting with https://"
        : issue.message;
    default:
      return issue.message;
  }
}

export function parseSourcesYaml(text: string, fileName = "sources.yaml"): SourceConfig[] {
  const data = parseYaml(text, fileName);
  const result = sourcesFileSchema.safeParse(data);
  if (!result.success) throw new ConfigError(describeIssues(fileName, result.error));
  return result.data.sources;
}

export function parseSettingsYaml(text: string, fileName = "settings.yaml"): Settings {
  const data = parseYaml(text, fileName) ?? {};
  const result = settingsSchema.safeParse(data);
  if (!result.success) throw new ConfigError(describeIssues(fileName, result.error));
  return result.data;
}

function parseYaml(text: string, fileName: string): unknown {
  try {
    return parse(text);
  } catch (err) {
    throw new ConfigError(`${fileName} is not valid YAML: ${(err as Error).message}`);
  }
}

export interface LoadedConfig {
  sources: SourceConfig[];
  settings: Settings;
  /** Files copied from the examples on this run (first run). */
  created: string[];
}

/**
 * Reads sources.yaml and settings.yaml from the config folder. On first run copies the examples
 * from the repo's config/ folder so a fresh install works out of the box.
 */
export function loadConfig(configDir: string): LoadedConfig {
  mkdirSync(configDir, { recursive: true });
  const created: string[] = [];
  for (const name of ["sources.yaml", "settings.yaml"]) {
    const target = join(configDir, name);
    if (!existsSync(target)) {
      copyFileSync(join(exampleDir, name.replace(".yaml", ".example.yaml")), target);
      created.push(target);
    }
  }
  const sourcesFile = join(configDir, "sources.yaml");
  const settingsFile = join(configDir, "settings.yaml");
  return {
    sources: parseSourcesYaml(readFileSync(sourcesFile, "utf8"), sourcesFile),
    settings: parseSettingsYaml(readFileSync(settingsFile, "utf8"), settingsFile),
    created,
  };
}
