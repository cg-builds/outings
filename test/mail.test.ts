import { readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  cleanSubject,
  newsletterAdapter,
  parseMailboxUrl,
  senderAddress,
  senderAllowed,
} from "../src/adapters/newsletter.ts";
import type { AdapterContext } from "../src/adapters/types.ts";
import { settingsSchema, sourceSchema } from "../src/config/schema.ts";
import type { ChatOptions, ChatResult, LlmClient } from "../src/llm/ollama.ts";
import { ImapClient, ImapError, imapDate, quote, ResponseReader } from "../src/mail/imap.ts";
import { decodeEncodedWords, decodeQuotedPrintable, parseMessage } from "../src/mail/mime.ts";
import { envName } from "../src/mail/secrets.ts";

const EML = readFileSync(new URL("./fixtures/mail/sample-newsletter.eml", import.meta.url));

/** A scripted IMAP server on the other end of a Duplex. Records every command it receives. */
class FakeImapServer extends Duplex {
  commands: string[] = [];
  private readonly message: Buffer;
  private readonly password: string;

  constructor(message: Buffer, password = "app-pass") {
    super();
    this.message = message;
    this.password = password;
    setImmediate(() => this.push("* OK fake IMAP ready\r\n"));
  }

  override _read(): void {}

  override _write(chunk: Buffer, _enc: BufferEncoding, done: () => void): void {
    const line = chunk.toString().trim();
    this.commands.push(line);
    const [tag, verb, ...rest] = line.split(" ");
    const reply = (text: string) => setImmediate(() => this.push(text));
    switch (verb?.toUpperCase()) {
      case "LOGIN":
        reply(
          rest.join(" ").includes(`"${this.password}"`)
            ? `${tag} OK logged in\r\n`
            : `${tag} NO bad password\r\n`,
        );
        break;
      case "EXAMINE":
        reply(`* 2 EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
        break;
      case "UID":
        if (rest[0] === "SEARCH") reply(`* SEARCH 7 9\r\n${tag} OK search done\r\n`);
        else {
          const uid = rest[1];
          const head = Buffer.from(`* 1 FETCH (UID ${uid} BODY[] {${this.message.length}}\r\n`);
          reply(
            Buffer.concat([
              head,
              this.message,
              Buffer.from(`)\r\n${tag} OK fetch done\r\n`),
            ]) as never,
          );
        }
        break;
      case "LOGOUT":
        reply(`* BYE\r\n${tag} OK bye\r\n`);
        break;
      default:
        reply(`${tag} BAD unknown\r\n`);
    }
    done();
  }
}

describe("MIME", () => {
  it("decodes encoded-word headers", () => {
    expect(decodeEncodedWords("=?UTF-8?Q?Story_time?=")).toBe("Story time");
    expect(decodeEncodedWords("=?UTF-8?B?RGVjZW1iZXIgYXQgdGhlIGxpYnJhcnkg4piD?=")).toBe(
      "December at the library ☃",
    );
  });

  it("decodes quoted-printable with soft breaks and UTF-8 bytes", () => {
    expect(new TextDecoder().decode(decodeQuotedPrintable("10:30 =E2=80=93 11=\r\n:15"))).toBe(
      "10:30 – 11:15",
    );
  });

  it("reads the newsletter, preferring the full HTML part over the plain stub", () => {
    const m = parseMessage(EML);
    expect(m.messageId).toBe("sample-001@example.org");
    expect(m.subject).toBe("December at the library ☃");
    expect(m.from).toContain("Example Town Library");
    expect(m.date?.toISOString()).toBe("2026-12-01T14:15:00.000Z");
    expect(m.text).toContain("Toddler Story Time");
    expect(m.text).toContain("10:30 – 11:15 am");
    expect(m.text).toContain("Cost: $5 per kid.");
    expect(m.text).not.toContain("View this email");
  });
});

describe("IMAP", () => {
  it("quotes strings and refuses line breaks", () => {
    expect(quote('pa"ss\\word')).toBe('"pa\\"ss\\\\word"');
    expect(() => quote("a\r\nb")).toThrow(ImapError);
  });

  it("formats SEARCH dates", () => {
    expect(imapDate(new Date("2026-12-01T00:00:00Z"))).toBe("01-Dec-2026");
  });

  it("keeps literals with their line, even when split across chunks", () => {
    const r = new ResponseReader();
    expect(r.push(Buffer.from("* 1 FETCH (BODY[] {5}\r\nhe"))).toEqual([]);
    const lines = r.push(Buffer.from("llo)\r\nA1 OK\r\n"));
    expect(lines.map((l) => l.line)).toEqual(["* 1 FETCH (BODY[] {5})", "A1 OK"]);
    expect(lines[0]?.literals[0]?.toString()).toBe("hello");
  });

  it("logs in, opens the label read-only, searches and fetches without marking read", async () => {
    const server = new FakeImapServer(EML);
    const client = new ImapClient(server);
    await client.greeting();
    await client.login("family@example.com", "app-pass");
    await client.examine("Outings");
    expect(await client.searchSince(new Date("2026-11-10T00:00:00Z"))).toEqual([7, 9]);
    const raw = await client.fetchRaw(9);
    expect(raw?.equals(EML)).toBe(true);
    await client.logout();
    const verbs = server.commands.map((c) => c.split(" ").slice(1, 3).join(" "));
    expect(verbs).toContain('EXAMINE "Outings"');
    expect(server.commands.some((c) => c.includes("BODY.PEEK[]"))).toBe(true);
    expect(server.commands.some((c) => /\bSELECT\b|\bSTORE\b/.test(c))).toBe(false);
  });

  it("never puts the password in an error", async () => {
    const client = new ImapClient(new FakeImapServer(EML, "right"));
    await client.greeting();
    const err = await client.login("me@example.com", "wrong-secret").catch((e: Error) => e);
    expect(err).toBeInstanceOf(ImapError);
    expect(String(err)).not.toContain("wrong-secret");
  });
});

class FakeLlm implements LlmClient {
  texts: string[] = [];
  async chat(options: ChatOptions): Promise<ChatResult> {
    this.texts.push(options.messages[1]?.content ?? "");
    const events = [
      {
        title: "Toddler Story Time",
        date: "2026-12-12",
        start_time: "10:30",
        end_time: "11:15",
        venue_name: "Example Town Library",
        address: "1 Sample Street, Exampleville, NY 12345",
        town: "Exampleville",
        cost_text: "Free!",
        age_text: "ages 2 to 4",
        registration: "required",
      },
      {
        title: "Gingerbread Craft",
        date: "2026-12-15",
        start_time: "16:00",
        end_time: null,
        venue_name: null,
        address: null,
        town: "Rhinebeck",
        cost_text: "$5 per kid.",
        age_text: "all ages",
        registration: null,
      },
    ];
    return { content: JSON.stringify({ events }), evalMs: 1, promptTokens: 1, outputTokens: 1 };
  }
}

describe("newsletter adapter", () => {
  const source = sourceSchema.parse({
    id: "newsletters",
    name: "Newsletters",
    adapter: "newsletter",
    url: "imaps://imap.example.com:993/Outings",
    user: "family@example.com",
  });

  it("reads the mailbox URL", () => {
    expect(parseMailboxUrl("imaps://imap.gmail.com/Kid%20Events")).toEqual({
      host: "imap.gmail.com",
      port: 993,
      mailbox: "Kid Events",
    });
    expect(() => parseMailboxUrl("https://x.test/")).toThrow();
  });

  it("validates newsletter sources", () => {
    expect(() => sourceSchema.parse({ ...source, user: undefined })).toThrow(/user/);
    expect(() => sourceSchema.parse({ ...source, url: "https://x.test" })).toThrow(/imaps/);
  });

  function ctx(over: Partial<AdapterContext> = {}): AdapterContext {
    return {
      source,
      settings: settingsSchema.parse({}),
      fetcher: { get: async () => Promise.reject(new Error("no web")) },
      now: new Date("2026-12-02T12:00:00Z"),
      fromDate: "2026-12-02",
      toDate: "2027-02-28",
      llm: new FakeLlm(),
      secret: (name) => (name === "imap:newsletters" ? "app-pass" : null),
      ...over,
    };
  }

  it("turns a newsletter into grounded events, clearing what the text doesn't say", async () => {
    let server: FakeImapServer | undefined;
    const adapter = newsletterAdapter(async () => {
      server = new FakeImapServer(EML);
      return new ImapClient(server);
    });
    const out = await adapter(ctx());
    const events = out.events as {
      title: string;
      starts_at: string;
      town: string | null;
      age_text: string | null;
      age_min_months: number | null;
      extraction_method: string;
      registration: string | null;
    }[];
    // Both messages (uid 7 and 9) are the same sample, so the same keys repeat; sync keeps one.
    const story = events.find((e) => e.title === "Toddler Story Time");
    expect(story?.starts_at).toBe("2026-12-12T15:30:00.000Z");
    expect(story?.age_min_months).toBe(24);
    expect(story?.registration).toBe("required");
    expect(story?.extraction_method).toBe("llm");
    const craft = events.find((e) => e.title === "Gingerbread Craft");
    expect(craft?.town).toBeNull();
    expect(craft?.age_text).toBeNull();
    expect(out.notes.some((n) => n.includes("cleared"))).toBe(true);
    expect(server?.commands.some((c) => c.includes("LOGOUT"))).toBe(true);
  });

  it("reads only listed senders, plus mail the family forwards", async () => {
    expect(senderAddress("Macaroni KID <News@MacaroniKid.com>")).toBe("news@macaronikid.com");
    const list = ["macaronikid.com", "editor@hvparent.com"];
    expect(senderAllowed("Macaroni KID <news@macaronikid.com>", list, "family@example.com")).toBe(
      true,
    );
    expect(senderAllowed("x@hydepark.macaronikid.com", list, "family@example.com")).toBe(true);
    expect(senderAllowed("editor@hvparent.com", list, "family@example.com")).toBe(true);
    expect(senderAllowed("ads@hvparent.com", list, "family@example.com")).toBe(false);
    expect(senderAllowed("Me <Family@Example.com>", list, "family@example.com")).toBe(true);
    expect(senderAllowed("anyone@x.test", [], "family@example.com")).toBe(true);
    expect(cleanSubject("Fwd: FW: Storytime at the farm")).toBe("Storytime at the farm");

    const adapter = newsletterAdapter(async () => new ImapClient(new FakeImapServer(EML)));
    const blocked = await adapter(ctx({ source: { ...source, senders: ["macaronikid.com"] } }));
    expect(blocked.events).toHaveLength(0);
    expect(blocked.notes).toContain("skipped 2 messages from senders not on the list");
  });

  it("fails clearly without a saved password, before connecting", async () => {
    let connected = false;
    const adapter = newsletterAdapter(async () => {
      connected = true;
      return new ImapClient(new FakeImapServer(EML));
    });
    await expect(adapter(ctx({ secret: () => null }))).rejects.toThrow(/app password/);
    expect(connected).toBe(false);
  });

  it("names the env var used to override a secret", () => {
    expect(envName("imap:newsletters")).toBe("OUTINGS_SECRET_IMAP_NEWSLETTERS");
  });
});
