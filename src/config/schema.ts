import { z } from "zod";

export const adapterNames = [
  "ics",
  "tec-rest",
  "dutchess",
  "llm-page",
  "newsletter",
  "jsonld",
  "assabet",
  "libcal",
  "engaged-patrons",
  "librarymarket",
  "squarespace",
  "nys-parks",
  "nps",
  "eventbrite",
] as const;
export type AdapterName = (typeof adapterNames)[number];

const venueSchema = z
  .object({
    name: z.string().min(1).nullable().default(null),
    address: z.string().min(1).nullable().default(null),
    town: z.string().min(1).nullable().default(null),
  })
  .strict();

export const sourceSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and dashes, like my-library"),
    name: z.string().min(1),
    adapter: z.enum(adapterNames),
    url: z.url(),
    enabled: z.boolean().default(true),
    /** Keep only events that carry at least one of these categories (case insensitive). */
    categories: z.array(z.string().min(1)).optional(),
    /** ics: the feed is a My Calendar feed that takes ?yr=&month= for later months. */
    month_params: z.boolean().default(false),
    /** dutchess: calendar category id, for example 13 for Family Fun. */
    category_id: z.number().int().positive().optional(),
    /** Used when an event gives no venue of its own. */
    default_venue: venueSchema.optional(),
    /** Events from this source are indoors (or outdoors) unless the listing says otherwise. */
    venue_setting: z.enum(["indoor", "outdoor"]).optional(),
    /** newsletter: the mail address to log in with. The app password is a saved secret. */
    user: z.string().min(3).optional(),
    /** newsletter: read messages from the last this many days. */
    since_days: z.number().int().min(1).max(120).default(21),
    /** newsletter: read at most this many of the newest messages per sync. */
    max_messages: z.number().int().min(1).max(200).default(25),
    /**
     * newsletter: read only mail from these senders (an address, or a domain like
     * macaronikid.com). Mail you forward from `user` is always read. Empty reads every message.
     */
    senders: z.array(z.string().min(3)).default([]),
    /** Keep only events that look meant for kids (words like storytime, family, toddler, ages). */
    kid_filter: z.boolean().default(false),
    /**
     * Serve pages from the disk cache without asking the server until they are this many hours
     * old. Use it for sites that ask to be read rarely.
     */
    refresh_hours: z
      .number()
      .min(1)
      .max(24 * 14)
      .optional(),
    /** Give up on this source after this many seconds; the other sources still run. */
    timeout_seconds: z.number().int().min(10).max(1800).default(300),
    /**
     * "respect" (default) obeys robots.txt. "owner-approved" is for a site the family has decided
     * to read anyway, gently: it needs refresh_hours of 24 or more and reads only list pages.
     */
    robots: z.enum(["respect", "owner-approved"]).default("respect"),
    /** librarymarket: list pages to read, 24 events each. */
    max_pages: z.number().int().min(1).max(20).default(3),
    /** nys-parks: park names as the site writes them ("Staatsburgh State Historic Site"). */
    parks: z.array(z.string().min(1)).optional(),
    /** nys-parks: region filters as the site writes them ("Taconic", "Palisades"). */
    regions: z.array(z.string().min(1)).optional(),
    /** nps: park codes, like hofr (Roosevelt home), vama (Vanderbilt), elro (Eleanor Roosevelt). */
    park_codes: z
      .array(z.string().regex(/^[a-z]{4}$/, "a 4 letter park code like hofr"))
      .optional(),
    /** eventbrite: organizer ids from organizer page addresses. */
    organizer_ids: z.array(z.string().regex(/^\d+$/, "digits only")).optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.robots === "owner-approved" && (s.refresh_hours ?? 0) < 24) {
      ctx.addIssue({
        code: "custom",
        path: ["refresh_hours"],
        message:
          "robots: owner-approved needs refresh_hours of 24 or more (read at most once a day)",
      });
    }
    if (s.adapter === "nps" && (!s.park_codes || s.park_codes.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["park_codes"],
        message: "nps sources need park_codes",
      });
    }
    if (s.adapter === "eventbrite" && (!s.organizer_ids || s.organizer_ids.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["organizer_ids"],
        message: "eventbrite sources need organizer_ids",
      });
    }
    if (s.adapter === "newsletter" && !s.url.startsWith("imaps://")) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: "newsletter url looks like imaps://imap.gmail.com:993/Outings",
      });
    }
    if (s.adapter === "newsletter" && !s.user) {
      ctx.addIssue({
        code: "custom",
        path: ["user"],
        message: "newsletter sources need user (the mail address)",
      });
    }
  });

export type SourceConfig = z.infer<typeof sourceSchema>;

export const sourcesFileSchema = z
  .object({
    sources: z.array(sourceSchema).min(1, "add at least one source"),
  })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.sources.forEach((s, i) => {
      if (seen.has(s.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["sources", i, "id"],
          message: `"${s.id}" is used by more than one source`,
        });
      }
      seen.add(s.id);
    });
  });

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use 24 hour time like 13:00");

export const kidSchema = z
  .object({
    name: z.string().min(1),
    /** YYYY-MM-DD. Null until the family fills it in; age matching then needs --age-months. */
    birthdate: z.iso.date("use a date like 2022-05-17").nullable().default(null),
    /** Usual nap, local time. Events whose trip overlaps it are flagged. */
    nap: z.object({ start: hhmm, end: hhmm }).strict().nullable().default(null),
  })
  .strict();

export type Kid = z.infer<typeof kidSchema>;

export const settingsSchema = z
  .object({
    /** How far ahead to collect events, in months after the current one. */
    months_ahead: z.number().int().min(0).max(12).default(2),
    /** Zone used to read local times from sources that give no zone. */
    timezone: z.string().min(1).default("America/New_York"),
    /** Sync again on start or logon when the last good run is older than this. */
    catch_up_hours: z.number().positive().default(20),
    /** Daily scheduled run time, 24 hour HH:MM. Afternoon, since many home PCs are off in the morning. */
    schedule_time: hhmm.default("13:00"),
    /** Minimum gap between two requests to the same host. */
    request_interval_ms: z.number().int().min(250).default(1000),
    /** Where drives start. With lat/lng null, the label is geocoded (a town is fine). */
    home: z
      .object({
        label: z.string().min(1),
        lat: z.number().min(-90).max(90).nullable().default(null),
        lng: z.number().min(-180).max(180).nullable().default(null),
      })
      .strict()
      .prefault({ label: "Hyde Park, NY" }),
    kids: z.array(kidSchema).default([]),
    /**
     * The family's own fallback places (parks, libraries, play spaces) for a day with nothing
     * on, or a rainy one. Only what the family writes here; the app never makes these up.
     */
    places: z
      .array(
        z
          .object({
            name: z.string().min(1),
            /** "indoor", "outdoor" or "both". */
            setting: z.enum(["indoor", "outdoor", "both"]),
            kind: z.string().min(1).nullable().default(null),
            address: z.string().min(1).nullable().default(null),
            hours: z.string().min(1).nullable().default(null),
            url: z
              .url({ protocol: /^https?$/ })
              .nullable()
              .default(null),
            note: z.string().min(1).nullable().default(null),
          })
          .strict(),
      )
      .default([]),
    /** Meal windows the weekend planner keeps free. Empty means no meal check. */
    meals: z
      .array(z.object({ name: z.string().min(1), start: hhmm, end: hhmm }).strict())
      .default([]),
    drive: z
      .object({
        /** Events farther than this are left out. */
        max_minutes: z.number().int().min(5).max(240).default(60),
        /** Roads are longer than a straight line; 1.3 suits the Hudson Valley. */
        road_factor: z.number().min(1).max(3).default(1.3),
        /** Average driving speed for the estimate, door to door. */
        average_mph: z.number().min(10).max(80).default(40),
      })
      .strict()
      .prefault({}),
    digest: z
      .object({
        /** Send the weekly email from the daily task. Off until the setup wizard fills this in. */
        enabled: z.boolean().default(false),
        /** Your address; the email is sent from and to it. Placeholder until set. */
        from: z.string().min(3).nullable().default(null),
        to: z.string().min(3).nullable().default(null),
        smtp_host: z.string().min(1).default("smtp.gmail.com"),
        /** Implicit TLS. Gmail: 465. */
        smtp_port: z.number().int().min(1).max(65535).default(465),
        /** Days between digests. */
        every_days: z.number().int().min(1).max(31).default(7),
        /** Address of the board for "open in Outings" links. */
        board_url: z.url().default("http://localhost:4517"),
      })
      .strict()
      .prefault({}),
    llm: z
      .object({
        /** Local Ollama server. Free, runs on this PC, no key. */
        url: z.url().default("http://127.0.0.1:11434"),
        /** Model used for messy pages and newsletters; see the eval table in the README. */
        model: z.string().min(1).default("qwen3.8:27b"),
        /** Model that reads flyer images (must accept images). */
        vision_model: z.string().min(1).default("qwen3.8:27b"),
      })
      .strict()
      .prefault({}),
    geocoding: z
      .object({
        /** Look venues up with OpenStreetMap Nominatim (free, no key). Off means no distances. */
        enabled: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type Settings = z.infer<typeof settingsSchema>;
