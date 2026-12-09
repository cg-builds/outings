import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSettingsYaml } from "../src/config/load.ts";
import {
  applySetup,
  cleanAppPassword,
  DIGEST_SECRET,
  readSetup,
  type SetupInput,
  setupSchema,
} from "../src/config/setup.ts";
import { getSecret, secretsFile } from "../src/mail/secrets.ts";

let dir: string;

const answers: SetupInput = {
  home: "Rhinebeck, NY",
  kids: [
    { name: "Sam", birthdate: "2022-04-01", nap: { start: "13:00", end: "15:00" } },
    { name: "Ari", birthdate: null, nap: null },
  ],
  maxMinutes: 45,
  meals: [{ name: "lunch", start: "12:00", end: "13:00" }],
  digest: { enabled: true, address: "family@example.com" },
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "outings-setup-"));
  copyFileSync(
    join(import.meta.dirname, "..", "config", "settings.example.yaml"),
    join(dir, "settings.yaml"),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("setup wizard", () => {
  it("writes the answers, keeps comments and other settings, and backs up the old file", () => {
    const before = readFileSync(join(dir, "settings.yaml"), "utf8");
    const settings = applySetup(dir, answers);
    const text = readFileSync(join(dir, "settings.yaml"), "utf8");
    expect(text).toContain("# Look up venue locations on OpenStreetMap");
    expect(readFileSync(join(dir, "settings.yaml.bak"), "utf8")).toBe(before);
    expect(settings.home).toEqual({ label: "Rhinebeck, NY", lat: null, lng: null });
    expect(settings.kids.map((k) => k.name)).toEqual(["Sam", "Ari"]);
    expect(settings.drive.max_minutes).toBe(45);
    expect(settings.drive.road_factor).toBe(1.3);
    expect(settings.digest).toMatchObject({
      enabled: true,
      from: "family@example.com",
      to: "family@example.com",
    });
    expect(parseSettingsYaml(text)).toEqual(settings);
    expect(readSetup(settings, dir)).toMatchObject({
      home: "Rhinebeck, NY",
      maxMinutes: 45,
      passwordSaved: false,
    });
  });

  it("keeps coordinates when the home didn't change", () => {
    writeFileSync(
      join(dir, "settings.yaml"),
      "home:\n  label: Rhinebeck, NY\n  lat: 41.9\n  lng: -73.9\n",
    );
    expect(applySetup(dir, answers).home).toEqual({
      label: "Rhinebeck, NY",
      lat: 41.9,
      lng: -73.9,
    });
  });

  it("starts from an empty file too", () => {
    writeFileSync(join(dir, "settings.yaml"), "");
    expect(applySetup(dir, answers).kids).toHaveLength(2);
  });

  it("refuses answers that don't make sense", () => {
    const bad = (over: Partial<SetupInput>) =>
      setupSchema.safeParse({ ...answers, ...over }).success;
    expect(bad({})).toBe(true);
    expect(bad({ digest: { enabled: true, address: null } })).toBe(false);
    expect(bad({ digest: { enabled: true, address: "not an email" } })).toBe(false);
    expect(bad({ meals: [{ name: "dinner", start: "19:00", end: "18:00" }] })).toBe(false);
    expect(bad({ kids: [{ name: "Sam", birthdate: "2022-13-40", nap: null }] })).toBe(false);
    expect(bad({ maxMinutes: 999 })).toBe(false);
    expect(setupSchema.safeParse({ ...answers, extra: 1 }).success).toBe(false);
  });

  it("never writes the app password into the YAML", () => {
    expect(cleanAppPassword("abcd efgh ijkl mnop")).toBe("abcdefghijklmnop");
    expect(() => cleanAppPassword("short")).toThrow("16 letters");
    applySetup(dir, { ...answers, password: "abcd efgh ijkl mnop" });
    expect(readFileSync(join(dir, "settings.yaml"), "utf8")).not.toContain("abcd");
    expect(existsSync(secretsFile(dir))).toBe(true);
    if (process.platform === "win32")
      expect(readFileSync(secretsFile(dir), "utf8")).not.toContain("abcdefgh");
    expect(getSecret(dir, DIGEST_SECRET)).toBe("abcdefghijklmnop");
    // A later save without a password keeps the saved one.
    applySetup(dir, answers);
    expect(getSecret(dir, DIGEST_SECRET)).toBe("abcdefghijklmnop");
  }, 30_000);
});
