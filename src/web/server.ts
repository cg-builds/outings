import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { icsFileName } from "../calendar/ics.ts";
import {
  type ApiContext,
  bulkIcs,
  eventIcs,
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

async function readBody(req: IncomingMessage, limit = 4096): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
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
  if (path === "/api/now" && req.method === "GET") {
    json(res, 200, rightNow(ctx, kid));
    return;
  }

  const m = /^\/api\/events\/(\d+)(\/calendar\.ics|\/going)?$/.exec(path);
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
