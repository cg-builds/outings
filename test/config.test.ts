import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, parseSettingsYaml, parseSourcesYaml } from "../src/config/load.ts";

const repoConfig = join(import.meta.dirname, "..", "config");

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected a ConfigError");
}

describe("config files", () => {
  it("the committed examples are valid", () => {
    const sources = parseSourcesYaml(
      readFileSync(join(repoConfig, "sources.example.yaml"), "utf8"),
    );
    expect(new Set(sources.map((s) => s.adapter))).toEqual(
      new Set([
        "ics",
        "tec-rest",
        "dutchess",
        "engaged-patrons",
        "assabet",
        "libcal",
        "librarymarket",
        "squarespace",
        "nys-parks",
        "nps",
        "eventbrite",
        "newsletter",
      ]),
    );
    // Sources that need a secret or a mail account start switched off.
    for (const s of sources.filter((s) => ["eventbrite", "newsletter"].includes(s.adapter))) {
      expect(s.enabled).toBe(false);
    }
    const settings = parseSettingsYaml(
      readFileSync(join(repoConfig, "settings.example.yaml"), "utf8"),
    );
    expect(settings).toMatchObject({ months_ahead: 2, catch_up_hours: 20 });
  });

  it("fills setting defaults for an empty file", () => {
    expect(parseSettingsYaml("")).toMatchObject({
      months_ahead: 2,
      timezone: "America/New_York",
      request_interval_ms: 1000,
      schedule_time: "13:00",
    });
  });

  it("explains a bad web address and an unknown adapter in plain words", () => {
    const message = errorOf(() =>
      parseSourcesYaml(`
sources:
  - id: lib
    name: Library
    adapter: rss
    url: hydeparklibrary.org/feed
`),
    );
    expect(message).toContain("There is a problem in sources.yaml");
    expect(message).toContain(
      "sources.yaml, sources[0].url: must be a full web address starting with https://",
    );
    expect(message).toContain(
      'sources.yaml, sources[0].adapter: must be one of "ics", "tec-rest", "dutchess"',
    );
  });

  it("explains a missing field and a typo", () => {
    const message = errorOf(() =>
      parseSourcesYaml(`
sources:
  - id: lib
    adapter: ics
    url: https://example.org/a.ics
  - id: lib
    name: Again
    adapter: ics
    url: https://example.org/b.ics
    enabeld: true
`),
    );
    expect(message).toContain("sources[0].name: this is required");
    expect(message).toContain('sources[1]: unknown setting "enabeld" (check the spelling)');
  });

  it("explains a duplicate id", () => {
    const message = errorOf(() =>
      parseSourcesYaml(`
sources:
  - { id: lib, name: One, adapter: ics, url: "https://example.org/a.ics" }
  - { id: lib, name: Two, adapter: ics, url: "https://example.org/b.ics" }
`),
    );
    expect(message).toContain('sources[1].id: "lib" is used by more than one source');
  });

  it("reports broken YAML", () => {
    expect(errorOf(() => parseSourcesYaml("sources: [unclosed"))).toMatch(
      /^sources.yaml is not valid YAML/,
    );
  });

  it("checks the schedule time format", () => {
    expect(errorOf(() => parseSettingsYaml('schedule_time: "6:30pm"'))).toContain(
      "use 24 hour time like 13:00",
    );
  });
});
