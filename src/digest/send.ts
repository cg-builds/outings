import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { icsFileName } from "../calendar/ics.ts";
import type { Settings } from "../config/schema.ts";
import { connectSmtp, type SmtpClient } from "../mail/smtp.ts";
import type { Week } from "../planner/week.ts";
import { composeDigest, type Digest } from "./compose.ts";

export class DigestError extends Error {
  override name = "DigestError";
}

export function digestFor(week: Week, settings: Settings): Digest {
  return composeDigest({
    kidName: week.kid?.name ?? null,
    today: week.today,
    timeZone: settings.timezone,
    plan: week.plan,
    radar: week.radar,
    picks: week.picks,
    boardUrl: settings.digest.board_url.replace(/\/$/, ""),
  });
}

/** Writes the digest as an HTML file to look at in a browser, without sending anything. */
export function writePreview(digest: Digest, dataDir: string): string {
  const file = join(dataDir, "digest-preview.html");
  writeFileSync(
    file,
    `<!doctype html><meta charset="utf-8"><title>${digest.subject.replace(/</g, "&lt;")}</title>\n${digest.html}\n`,
  );
  return file;
}

const STAMP = "digest-sent.json";

export function lastSent(dataDir: string): Date | null {
  const file = join(dataDir, STAMP);
  if (!existsSync(file)) return null;
  try {
    const at = new Date((JSON.parse(readFileSync(file, "utf8")) as { at: string }).at);
    return Number.isNaN(at.getTime()) ? null : at;
  } catch {
    return null;
  }
}

export function isDigestDue(settings: Settings, dataDir: string, now: Date): boolean {
  if (!settings.digest.enabled) return false;
  const last = lastSent(dataDir);
  return !last || now.getTime() - last.getTime() >= (settings.digest.every_days - 0.5) * 86_400_000;
}

export type SmtpConnector = (host: string, port: number) => Promise<SmtpClient>;

export async function sendDigest(
  digest: Digest,
  settings: Settings,
  password: string | null,
  dataDir: string,
  now: Date,
  connect: SmtpConnector = connectSmtp,
): Promise<void> {
  const { from, to, smtp_host, smtp_port } = settings.digest;
  if (!from || !to)
    throw new DigestError(
      "Set digest.from and digest.to in settings.yaml (the setup wizard does this).",
    );
  if (!password)
    throw new DigestError("No app password saved for the digest; run the setup wizard.");
  const client = await connect(smtp_host, smtp_port);
  await client.send(
    {
      from,
      to,
      subject: digest.subject,
      text: digest.text,
      html: digest.html,
      attachments: digest.ics
        ? [
            {
              filename: icsFileName("outings-weekend"),
              contentType: "text/calendar; charset=utf-8",
              content: digest.ics,
            },
          ]
        : [],
    },
    from,
    password,
  );
  writeFileSync(join(dataDir, STAMP), `${JSON.stringify({ at: now.toISOString(), to })}\n`);
}
