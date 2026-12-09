import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMap, parseDocument } from "yaml";
import { z } from "zod";
import { getSecret, setSecret } from "../mail/secrets.ts";
import { ConfigError, parseSettingsYaml } from "./load.ts";
import { kidSchema, type Settings } from "./schema.ts";

/**
 * The setup wizard's model: the few settings a family needs, in plain words. Saving edits
 * settings.yaml in place (comments and every other setting are kept) and keeps one backup copy.
 * The Gmail app password never goes in the YAML; it is encrypted for this Windows account.
 */

export const DIGEST_SECRET = "smtp:digest";

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use 24 hour time like 18:00");

export const setupSchema = z
  .object({
    /** A town or a street address; looked up on OpenStreetMap to measure drives. */
    home: z.string().trim().min(2, "enter a town or address").max(200),
    kids: z.array(kidSchema).max(8),
    maxMinutes: z.number().int().min(5).max(240),
    meals: z
      .array(z.object({ name: z.string().trim().min(1).max(40), start: hhmm, end: hhmm }).strict())
      .max(6),
    digest: z
      .object({
        enabled: z.boolean(),
        address: z.email("enter an email address like you@gmail.com").nullable(),
      })
      .strict(),
    /** Only sent when the family types a new one; empty or missing keeps the saved one. */
    password: z.string().max(200).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.digest.enabled && !v.digest.address)
      ctx.addIssue({
        code: "custom",
        path: ["digest", "address"],
        message: "add the email address to send to",
      });
    for (const [i, m] of v.meals.entries())
      if (m.end <= m.start)
        ctx.addIssue({
          code: "custom",
          path: ["meals", i, "end"],
          message: "ends before it starts",
        });
    for (const [i, k] of v.kids.entries())
      if (k.nap && k.nap.end <= k.nap.start)
        ctx.addIssue({
          code: "custom",
          path: ["kids", i, "nap"],
          message: "nap ends before it starts",
        });
  });

export type SetupInput = z.infer<typeof setupSchema>;

export interface SetupView extends Omit<SetupInput, "password"> {
  passwordSaved: boolean;
}

export function readSetup(settings: Settings, configDir: string): SetupView {
  let passwordSaved = false;
  try {
    passwordSaved = getSecret(configDir, DIGEST_SECRET) !== null;
  } catch {
    // An unreadable secret counts as not saved; the wizard asks again.
  }
  return {
    home: settings.home.label,
    kids: settings.kids,
    maxMinutes: settings.drive.max_minutes,
    meals: settings.meals,
    digest: { enabled: settings.digest.enabled, address: settings.digest.to },
    passwordSaved,
  };
}

/** Gmail shows app passwords as four groups of four letters; spaces are only for reading. */
export function cleanAppPassword(value: string): string {
  const cleaned = value.replace(/\s+/g, "");
  if (cleaned.length < 8 || cleaned.length > 64)
    throw new ConfigError("The app password looks wrong: Gmail's has 16 letters.");
  return cleaned;
}

/**
 * Writes the wizard's answers into settings.yaml and returns the new settings. Validates the
 * whole file before writing, so a bad answer never leaves a broken file behind.
 */
export function applySetup(configDir: string, input: SetupInput): Settings {
  const file = join(configDir, "settings.yaml");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const doc = parseDocument(text.trim() ? text : "{}");
  if (doc.errors.length)
    throw new ConfigError("settings.yaml has a YAML error; fix it by hand first.");
  if (!isMap(doc.contents))
    throw new ConfigError("settings.yaml should be a list of settings; fix it by hand first.");
  const oldLabel = doc.getIn(["home", "label"]);
  // A new place means new coordinates; null makes the app look the label up again.
  if (oldLabel !== input.home)
    doc.setIn(["home"], doc.createNode({ label: input.home, lat: null, lng: null }));
  doc.setIn(["kids"], doc.createNode(input.kids));
  doc.setIn(["meals"], doc.createNode(input.meals));
  doc.setIn(["drive", "max_minutes"], input.maxMinutes);
  doc.setIn(["digest", "enabled"], input.digest.enabled);
  // New nodes, so the example file's "placeholder" comments don't sit next to a real address.
  doc.setIn(["digest", "from"], doc.createNode(input.digest.address));
  doc.setIn(["digest", "to"], doc.createNode(input.digest.address));
  const next = doc.toString();
  const settings = parseSettingsYaml(next);
  const password = input.password?.trim() ? cleanAppPassword(input.password) : null;
  if (existsSync(file)) copyFileSync(file, `${file}.bak`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, next);
  renameSync(tmp, file);
  if (password) setSecret(configDir, DIGEST_SECRET, password);
  return settings;
}
