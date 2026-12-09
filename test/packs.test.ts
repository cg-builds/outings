import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSourcesYaml } from "../src/config/load.ts";
import { applyImport, exportPack, parsePack, planImport } from "../src/config/packs.ts";
import { makeSource } from "./helpers.ts";

const repoPack = join(import.meta.dirname, "..", "config", "packs", "dutchess-county.yaml");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "outings-packs-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("source packs", () => {
  it("exports only public web sources, and the result imports", () => {
    const sources = [
      makeSource({ id: "lib", adapter: "ics", url: "https://lib.example.org/feed.ics" }),
      makeSource({
        id: "mail",
        adapter: "newsletter",
        url: "imaps://imap.example.com:993/Outings",
        user: "someone@example.com",
      }),
    ];
    const out = exportPack(sources, { name: "Test pack" });
    expect(out.included).toBe(1);
    expect(out.skipped).toEqual(["mail"]);
    expect(out.text).not.toContain("someone@example.com");
    expect(out.text).not.toContain("imaps://");
    expect(parsePack(out.text).sources.map((s) => s.id)).toEqual(["lib"]);
  });

  it("reads the committed starter pack", () => {
    const pack = parsePack(readFileSync(repoPack, "utf8"));
    expect(pack.sources.length).toBeGreaterThanOrEqual(3);
  });

  it("refuses account sources, plain http and broken packs", () => {
    const base = "outings_pack: 1\nname: X\nsources:\n";
    expect(() =>
      parsePack(
        `${base}  - { id: m, name: M, adapter: newsletter, url: "imaps://imap.example.com/x", user: a@b.c }\n`,
      ),
    ).toThrow("need an account");
    expect(() =>
      parsePack(`${base}  - { id: h, name: H, adapter: ics, url: "http://example.org/a.ics" }\n`),
    ).toThrow("https://");
    expect(() => parsePack("outings_pack: 2\nname: X\nsources: []\n")).toThrow();
    expect(() => parsePack("::: not yaml")).toThrow();
  });

  it("adds only new calendars, keeps the file's comments, and backs it up", () => {
    const file = join(dir, "sources.yaml");
    const before = [
      "# my sources",
      "sources:",
      "  - id: hyde-park-library",
      "    name: Library",
      "    adapter: ics",
      "    url: https://hydeparklibrary.org/feed/my-calendar-ics",
      "  - id: destination-dutchess",
      "    name: Something else",
      "    adapter: ics",
      "    url: https://other.example.org/x.ics",
      "",
    ].join("\n");
    writeFileSync(file, before);
    const pack = parsePack(readFileSync(repoPack, "utf8"));
    const plan = planImport(parseSourcesYaml(before), pack);
    expect(plan.add.map((s) => s.id)).toEqual(["mid-hudson-discovery-museum"]);
    expect(plan.skip.map((s) => s.id)).toEqual(["hyde-park-library", "destination-dutchess"]);
    applyImport(file, pack, plan);
    const after = readFileSync(file, "utf8");
    expect(after).toContain("# my sources");
    expect(after).toContain('From the pack "Dutchess County starter"');
    expect(parseSourcesYaml(after).map((s) => s.id)).toEqual([
      "hyde-park-library",
      "destination-dutchess",
      "mid-hudson-discovery-museum",
    ]);
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(before);
  });
});
