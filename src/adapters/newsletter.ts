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

/** The bare address in a From header: "Macaroni KID <news@macaronikid.com>" gives the address. */
export function senderAddress(from: string): string {
  const angle = /<([^>]+)>/.exec(from)?.[1];
  return (angle ?? from).trim().toLowerCase();
}

/**
 * True when a message should be read: no allowlist, mail the family forwards or sends from their
 * own address, or a sender on the list (a full address, or a domain that also covers subdomains).
 */
export function senderAllowed(from: string, senders: string[], user: string | undefined): boolean {
  if (senders.length === 0) return true;
  const address = senderAddress(from);
  if (user && address === user.trim().toLowerCase()) return true;
  const domain = address.split("@")[1] ?? "";
  return senders.some((entry) => {
    const e = entry.trim().toLowerCase().replace(/^@/, "");
    if (e.includes("@")) return address === e;
    return domain === e || domain.endsWith(`.${e}`);
  });
}

/** "Fwd: Fw: Storytime" gives "Storytime"; the forwarded body stays as it is for the LLM. */
export function cleanSubject(subject: string): string {
  return subject.replace(/^(\s*(fwd?|fw)\s*:\s*)+/i, "").trim();
}

export type ImapConnector = (host: string, port: number) => Promise<ImapClient>;

export function newsletterAdapter(connect: ImapConnector = connectImap): Adapter {
  return async (ctx: AdapterContext): Promise<AdapterOutput> => {
    const { source, settings } = ctx;
    if (!ctx.llm) throw new Error("newsletter sources need the local LLM (settings.llm)");
    if (!source.user) throw new Error("newsletter source needs `user`, the mail address");
    // The Setup tab saves one Gmail app password for the weekly email; Gmail accepts the same
    // one for IMAP, so a newsletter source on that address reuses it.
    const sameAccount = [settings.digest.from, settings.digest.to].some(
      (a) => a && a.trim().toLowerCase() === source.user?.trim().toLowerCase(),
    );
    const password =
      ctx.secret?.(`imap:${source.id}`) ?? (sameAccount ? ctx.secret?.("smtp:digest") : null);
    if (!password)
      throw new Error(
        `no app password saved for ${source.id}; enter it in the Setup tab (step 4) for the same address`,
      );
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
      let notOnList = 0;
      for (const uid of uids) {
        const raw = await client.fetchRaw(uid);
        if (!raw) continue;
        const msg = parseMessage(raw);
        if (!senderAllowed(msg.from, source.senders, source.user)) {
          notOnList++;
          continue;
        }
        if (!msg.text) continue;
        const today = msg.date ? localDate(msg.date, settings.timezone) : ctx.fromDate;
        const r = await extractEvents(ctx.llm, `${cleanSubject(msg.subject)}\n\n${msg.text}`, {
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
          // Past and undated items are dropped: toEventInput returns null without a date.
          if (input && input.starts_at.slice(0, 10) >= ctx.fromDate) events.push(input);
        }
      }
      if (notOnList > 0) notes.push(`skipped ${notOnList} messages from senders not on the list`);
    } finally {
      await client.logout();
    }
    return { events, httpStatus: null, notes };
  };
}
