import { localDate } from "../events/time.ts";
import { extractEvents } from "../llm/extract.ts";
import { toEventInput } from "../llm/to-event.ts";
import { connectImap, type ImapClient } from "../mail/imap.ts";
import { parseMessage } from "../mail/mime.ts";
import type { Adapter, AdapterContext, AdapterOutput } from "./types.ts";

/**
 * Event newsletters from a mail label over IMAP, read by the local LLM.
 *
 * Source url: imaps://imap.gmail.com:993/Outings (host, port, label). `user` is the address.
 * The app password is a secret named "imap:<source id>" (setup wizard), never in YAML.
 * The mailbox is opened read-only (EXAMINE) and fetched with BODY.PEEK, so nothing is marked read.
 */

export interface MailboxTarget {
  host: string;
  port: number;
  mailbox: string;
}

export function parseMailboxUrl(url: string): MailboxTarget {
  const u = new URL(url);
  if (u.protocol !== "imaps:")
    throw new Error(`newsletter url must start with imaps://, not ${u.protocol}`);
  const mailbox = decodeURIComponent(u.pathname.replace(/^\//, "")) || "INBOX";
  return { host: u.hostname, port: u.port ? Number(u.port) : 993, mailbox };
}

export type ImapConnector = (host: string, port: number) => Promise<ImapClient>;

export function newsletterAdapter(connect: ImapConnector = connectImap): Adapter {
  return async (ctx: AdapterContext): Promise<AdapterOutput> => {
    const { source, settings } = ctx;
    if (!ctx.llm) throw new Error("newsletter sources need the local LLM (settings.llm)");
    if (!source.user) throw new Error("newsletter source needs `user`, the mail address");
    const password = ctx.secret?.(`imap:${source.id}`);
    if (!password) throw new Error(`no app password saved for ${source.id}; run the setup wizard`);
    const target = parseMailboxUrl(source.url);
    const since = new Date(ctx.now.getTime() - source.since_days * 86_400_000);

    const client = await connect(target.host, target.port);
    const notes: string[] = [];
    const events: unknown[] = [];
    try {
      await client.greeting();
      await client.login(source.user, password);
      await client.examine(target.mailbox);
      const uids = (await client.searchSince(since)).slice(-source.max_messages);
      for (const uid of uids) {
        const raw = await client.fetchRaw(uid);
        if (!raw) continue;
        const msg = parseMessage(raw);
        if (!msg.text) continue;
        const today = msg.date ? localDate(msg.date, settings.timezone) : ctx.fromDate;
        const r = await extractEvents(ctx.llm, `${msg.subject}\n\n${msg.text}`, {
          model: settings.llm.model,
          today,
        });
        if (r.error) {
          notes.push(`message ${uid}: ${r.error}`);
          continue;
        }
        if (r.dropped.length > 0)
          notes.push(`message ${uid}: cleared ${r.dropped.length} unsupported fields`);
        for (const e of r.events) {
          const input = toEventInput(e, {
            origin: msg.messageId ?? `uid-${uid}`,
            timeZone: settings.timezone,
            sourceUrl: null,
            text: msg.text,
          });
          if (input && input.starts_at.slice(0, 10) >= ctx.fromDate) events.push(input);
        }
      }
    } finally {
      await client.logout();
    }
    return { events, httpStatus: null, notes };
  };
}
