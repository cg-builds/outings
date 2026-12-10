import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { icsFileName } from "../calendar/ics.ts";
import { ConfigError, loadConfig } from "../config/load.ts";
import { applyImport, exportPack, parsePack, planImport } from "../config/packs.ts";
import { applySetup, readSetup, setupSchema } from "../config/setup.ts";
import { localDate } from "../events/time.ts";
import {
  deleteEntry,
  JournalError,
  MAX_PHOTO_BYTES,
  readPhoto,
  saveEntry,
  savePhoto,
} from "../family/journal.ts";
import { SecretError } from "../mail/secrets.ts";
import { sourceHealth } from "../sync/health.ts";
import {
  type ApiContext,
  bulkIcs,
  eventIcs,
  familyView,
  fullCard,
  listEvents,
  meta,
  rightNow,
  setGoing,
  weekView,
} from "./api.ts";
import { FONT_FILES } from "./fonts.ts";

export const publicDir = join(import.meta.dirname, "..", "..", "public");

/** The only files served from public/. A fixed list rules out path tricks. */
const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/cork.svg": { file: "cork.svg", type: "image/svg+xml" },
  "/stamp-grain.svg": { file: "stamp-grain.svg", type: "image/svg+xml" },
  "/tape.svg": { file: "tape.svg", type: "image/svg+xml" },
};

const CSP = [
  "default-src 'self'",
  "img-src 'self' https: data:",
  "style-src 'self'",
  "font-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  type = "application/json; charset=utf-8",
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": CSP,
    ...extra,
  });
  res.end(body);
}

function json(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, JSON.stringify(value));
}

class TooLarge extends Error {}

async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new TooLarge("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readBody(req: IncomingMessage, limit = 4096): Promise<string> {
  return (await readBytes(req, limit)).toString("utf8");
}

/** Reads a JSON object body; answers 415 or 400 itself and returns null when it can't. */
async function jsonBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<Record<string, unknown> | null> {
  // A JSON body can't be sent cross-site without a preflight, which we never approve.
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    json(res, 415, { error: "Send JSON." });
    return null;
  }
  try {
    const value: unknown = JSON.parse(await readBody(req, 16_384));
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch (err) {
    if (err instanceof TooLarge) {
      json(res, 413, { error: "Too much text." });
      return null;
    }
  }
  json(res, 400, { error: "Body must be a JSON object." });
  return null;
}

function intParam(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null) return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/**
 * Only answer requests addressed to localhost. Stops a web page on another site from reaching
 * the app through DNS rebinding.
 */
export function allowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  return [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(host.toLowerCase());
}

export async function handle(
  ctx: ApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
): Promise<void> {
  if (!allowedHost(req.headers.host, port)) {
    send(res, 403, "Outings only answers on localhost.", "text/plain; charset=utf-8");
    return;
  }
  const url = new URL(req.url ?? "/", `http://localhost:${port}`);
  const path = url.pathname;
  const kid = url.searchParams.get("kid");

  const font = FONT_FILES[path];
  if (font && req.method === "GET") {
    send(res, 200, readFileSync(font), "font/woff2");
    return;
  }

  const asset = STATIC[path];
  if (asset && req.method === "GET") {
    send(res, 200, readFileSync(join(publicDir, asset.file), "utf8"), asset.type);
    return;
  }

  if (path === "/api/meta" && req.method === "GET") {
    json(res, 200, meta(ctx));
    return;
  }
  if (path === "/api/events" && req.method === "GET") {
    const days = intParam(url.searchParams.get("days"), 14, 1, 120);
    const all = url.searchParams.get("all") === "1";
    json(res, 200, { events: listEvents(ctx, { kid, days, all }) });
    return;
  }
  if (path === "/api/week" && req.method === "GET") {
    json(res, 200, await weekView(ctx, kid));
    return;
  }
  if (path === "/api/calendar.ics" && req.method === "GET") {
    const going = url.searchParams.get("going") === "1";
    const days = intParam(url.searchParams.get("days"), 14, 1, 120);
    const ics = bulkIcs(ctx, { kid, days, going });
    send(res, 200, ics.body, "text/calendar; charset=utf-8", {
      "Content-Disposition": `attachment; filename="${going ? "outings-going" : "outings-picks"}.ics"`,
    });
    return;
  }
  if (path === "/api/sources" && req.method === "GET") {
    const today = localDate(new Date(), ctx.settings.timezone);
    json(res, 200, { sources: sourceHealth(ctx.db, today) });
    return;
  }
  if (path === "/api/now" && req.method === "GET") {
    json(res, 200, rightNow(ctx, kid));
    return;
  }

  if (path === "/api/setup" && ctx.configDir) {
    if (req.method === "GET") {
      json(res, 200, readSetup(ctx.settings, ctx.configDir));
      return;
    }
    if (req.method === "PUT") {
      const body = await jsonBody(req, res);
      if (!body) return;
      const parsed = setupSchema.safeParse(body);
      if (!parsed.success) {
        json(res, 400, {
          error: "Some answers need a fix.",
          problems: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
        return;
      }
      try {
        const settings = applySetup(ctx.configDir, parsed.data);
        const moved = settings.home.label !== ctx.settings.home.label;
        ctx.settings = settings;
        if (moved && ctx.locateHome) ctx.home = await ctx.locateHome(settings);
      } catch (err) {
        if (err instanceof ConfigError || err instanceof SecretError) {
          json(res, 400, { error: err.message });
          return;
        }
        throw err;
      }
      json(res, 200, { ...readSetup(ctx.settings, ctx.configDir), homeLocated: ctx.home !== null });
      return;
    }
  }

  if (path === "/api/pack" && ctx.configDir) {
    const configDir = ctx.configDir;
    if (req.method === "GET") {
      const { sources } = loadConfig(configDir);
      const pack = exportPack(sources, {
        name: "Our Outings calendars",
        area: null,
      });
      send(res, 200, pack.text, "text/yaml; charset=utf-8", {
        "Content-Disposition": 'attachment; filename="outings-pack.yaml"',
      });
      return;
    }
    if (req.method === "PUT") {
      // Not a CORS-simple type, so another site can't send it without a preflight.
      if (!req.headers["content-type"]?.startsWith("application/yaml")) {
        json(res, 415, { error: "Send the pack as application/yaml." });
        return;
      }
      try {
        const pack = parsePack(await readBody(req, 65_536), "the pack");
        const { sources } = loadConfig(configDir);
        const plan = planImport(sources, pack);
        const dry = url.searchParams.get("dry") === "1";
        if (!dry) applyImport(join(configDir, "sources.yaml"), pack, plan);
        json(res, 200, {
          name: pack.name,
          area: pack.area,
          added: !dry,
          add: plan.add.map((x) => ({ id: x.id, name: x.name, url: x.url })),
          skip: plan.skip,
        });
      } catch (err) {
        if (err instanceof TooLarge) json(res, 413, { error: "That pack is too big." });
        else if (err instanceof ConfigError) json(res, 400, { error: err.message });
        else throw err;
      }
      return;
    }
  }

  if (path === "/api/family" && req.method === "GET") {
    json(res, 200, familyView(ctx));
    return;
  }

  const j = /^\/api\/journal\/(\d+)(\/photo)?$/.exec(path);
  if (j) {
    const id = Number(j[1]);
    if (!j[2] && req.method === "DELETE") {
      if (deleteEntry(ctx.db, id)) json(res, 200, { id, deleted: true });
      else json(res, 404, { error: "No journal entry with that id." });
      return;
    }
    if (j[2] && req.method === "GET" && ctx.photoDir) {
      const photo = readPhoto(ctx.db, id, ctx.photoDir);
      if (photo) send(res, 200, photo.bytes, photo.type, { "Cache-Control": "no-cache" });
      else json(res, 404, { error: "No photo." });
      return;
    }
    if (j[2] && req.method === "PUT") {
      // Image types need a preflight cross-site, which we never approve.
      if (!/^image\/(jpeg|png|webp)$/.test(req.headers["content-type"] ?? "")) {
        json(res, 415, { error: "Send a JPEG, PNG or WebP image." });
        return;
      }
      if (!ctx.photoDir) {
        json(res, 503, { error: "Photos aren't set up." });
        return;
      }
      try {
        savePhoto(ctx.db, id, await readBytes(req, MAX_PHOTO_BYTES), ctx.photoDir);
      } catch (err) {
        if (err instanceof TooLarge) json(res, 413, { error: "Photos can be at most 8 MB." });
        else if (err instanceof JournalError) json(res, 400, { error: err.message });
        else throw err;
        return;
      }
      json(res, 200, { id, photo: true });
      return;
    }
  }

  const m = /^\/api\/events\/(\d+)(\/calendar\.ics|\/going|\/journal)?$/.exec(path);
  if (m) {
    const id = Number(m[1]);
    const tail = m[2] ?? "";
    if (tail === "" && req.method === "GET") {
      const card = fullCard(ctx, id, kid);
      if (card) json(res, 200, card);
      else json(res, 404, { error: "No event with that id." });
      return;
    }
    if (tail === "/calendar.ics" && req.method === "GET") {
      const ics = eventIcs(ctx, id);
      if (!ics) {
        json(res, 404, { error: "No event with that id." });
        return;
      }
      send(res, 200, ics.body, "text/calendar; charset=utf-8", {
        "Content-Disposition": `attachment; filename="${icsFileName(ics.title)}"`,
      });
      return;
    }
    if (tail === "/journal" && req.method === "PUT") {
      const body = await jsonBody(req, res);
      if (!body) return;
      const rating = body.rating ?? null;
      const note = body.note ?? null;
      const kidName = body.kid ?? null;
      if (
        (rating !== null && typeof rating !== "number") ||
        (note !== null && typeof note !== "string") ||
        (kidName !== null && typeof kidName !== "string")
      ) {
        json(res, 400, { error: "rating is a number, note and kid are text." });
        return;
      }
      try {
        const entry = saveEntry(
          ctx.db,
          { eventId: id, kid: kidName, rating, note },
          ctx.settings.timezone,
          ctx.now(),
        );
        json(res, 200, entry);
      } catch (err) {
        if (!(err instanceof JournalError)) throw err;
        json(res, err.message.startsWith("No event") ? 404 : 400, { error: err.message });
      }
      return;
    }
    if (tail === "/going" && req.method === "PUT") {
      // A JSON body can't be sent cross-site without a preflight, which we never approve.
      if (!req.headers["content-type"]?.startsWith("application/json")) {
        json(res, 415, { error: "Send JSON." });
        return;
      }
      let going: unknown;
      try {
        going = (JSON.parse(await readBody(req)) as { going?: unknown }).going;
      } catch {
        json(res, 400, { error: 'Body must be JSON like {"going": true}.' });
        return;
      }
      if (typeof going !== "boolean") {
        json(res, 400, { error: "going must be true or false." });
        return;
      }
      if (setGoing(ctx, id, going)) json(res, 200, { id, going });
      else json(res, 404, { error: "No event with that id." });
      return;
    }
  }
  json(res, 404, { error: "Not found." });
}

export function startServer(ctx: ApiContext, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    handle(ctx, req, res, port).catch((err: unknown) => {
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
      else res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
