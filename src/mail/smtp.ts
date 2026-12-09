import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import tls from "node:tls";

/**
 * A tiny SMTP sender over implicit TLS (port 465, as Gmail offers): EHLO, AUTH PLAIN, MAIL, RCPT,
 * DATA, QUIT. Built on node:tls, no dependency. The password goes only to the socket.
 */

export class SmtpError extends Error {
  override name = "SmtpError";
}

export interface Mail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; contentType: string; content: string }[];
}

const ADDRESS = /^[^\s<>@,;"]+@[^\s<>@,;"]+\.[^\s<>@,;"]+$/;

export function checkAddress(address: string): string {
  if (!ADDRESS.test(address))
    throw new SmtpError(`"${address}" doesn't look like an email address.`);
  return address;
}

/** RFC 2047 subject when it isn't plain ASCII. */
export function encodeHeader(value: string): string {
  if (/[\r\n]/.test(value)) throw new SmtpError("Header contains a line break.");
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function base64Lines(text: string): string {
  return (
    Buffer.from(text, "utf8")
      .toString("base64")
      .match(/.{1,76}/g) ?? []
  ).join("\r\n");
}

/** The full message: text and HTML alternatives, plus attachments (an .ics file). */
export function buildMessage(
  mail: Mail,
  now = new Date(),
  boundarySeed = randomBytes(8).toString("hex"),
): string {
  const mixed = `mixed-${boundarySeed}`;
  const alt = `alt-${boundarySeed}`;
  const lines = [
    `From: ${checkAddress(mail.from)}`,
    `To: ${checkAddress(mail.to)}`,
    `Subject: ${encodeHeader(mail.subject)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <outings-${boundarySeed}@outings.local>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    "",
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    `--${alt}`,
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(mail.text),
    `--${alt}`,
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(mail.html),
    `--${alt}--`,
  ];
  for (const a of mail.attachments ?? []) {
    if (!/^[\w.-]+$/.test(a.filename)) throw new SmtpError("Bad attachment name.");
    lines.push(
      `--${mixed}`,
      `Content-Type: ${a.contentType}; name="${a.filename}"`,
      `Content-Disposition: attachment; filename="${a.filename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      base64Lines(a.content),
    );
  }
  lines.push(`--${mixed}--`, "");
  return lines.join("\r\n");
}

export class SmtpClient {
  private readonly socket: Duplex;
  private buf = "";
  private waiting: (() => void) | null = null;
  private closed: Error | null = null;

  constructor(socket: Duplex) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      this.wake();
    });
    socket.on("error", (err) => {
      this.closed ??= new SmtpError(`Connection error: ${err.message}`);
      this.wake();
    });
    socket.on("close", () => {
      this.closed ??= new SmtpError("Connection closed.");
      this.wake();
    });
  }

  private wake(): void {
    const w = this.waiting;
    this.waiting = null;
    w?.();
  }

  /** Reads one full reply (multi-line replies use "250-" until "250 "). */
  async reply(timeoutMs = 30_000): Promise<{ code: number; text: string }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = /(^|\r\n)(\d{3}) [^\r\n]*\r\n/.exec(this.buf);
      if (m) {
        const end = m.index + m[0].length;
        const text = this.buf.slice(0, end);
        this.buf = this.buf.slice(end);
        return { code: Number(m[2]), text: text.trim() };
      }
      if (this.closed) throw this.closed;
      const left = deadline - Date.now();
      if (left <= 0) throw new SmtpError("The mail server took too long to answer.");
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiting = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  }

  async expect(code: number, what: string): Promise<void> {
    const r = await this.reply();
    if (r.code !== code)
      throw new SmtpError(`${what} failed: ${r.code} ${r.text.split("\r\n").pop() ?? ""}`);
  }

  async command(line: string, code: number, what = line.split(" ")[0] ?? line): Promise<void> {
    this.socket.write(`${line}\r\n`);
    await this.expect(code, what);
  }

  async send(mail: Mail, user: string, password: string): Promise<void> {
    await this.expect(220, "Greeting");
    await this.command("EHLO outings.local", 250);
    const token = Buffer.from(`\0${user}\0${password}`, "utf8").toString("base64");
    await this.command(`AUTH PLAIN ${token}`, 235, "Login");
    await this.command(`MAIL FROM:<${checkAddress(mail.from)}>`, 250);
    await this.command(`RCPT TO:<${checkAddress(mail.to)}>`, 250);
    await this.command("DATA", 354);
    const body = buildMessage(mail).replace(/^\./gm, "..");
    this.socket.write(`${body}\r\n.\r\n`);
    await this.expect(250, "Sending");
    try {
      await this.command("QUIT", 221);
    } catch {
      // Already sent; a server that hangs up early is fine.
    }
    this.socket.end();
  }
}

export function connectSmtp(host: string, port: number): Promise<SmtpClient> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host }, () =>
      resolve(new SmtpClient(socket)),
    );
    socket.once("error", (err) =>
      reject(new SmtpError(`Couldn't connect to ${host}: ${err.message}`)),
    );
  });
}
