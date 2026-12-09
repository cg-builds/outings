import type { Duplex } from "node:stream";
import tls from "node:tls";

/**
 * A tiny read-only IMAP client: LOGIN, EXAMINE (never SELECT, so nothing is marked read),
 * UID SEARCH, UID FETCH BODY.PEEK[], LOGOUT. Built on node:tls so it needs no dependency.
 * The password is only ever written to the socket, never logged or kept in errors.
 */

export class ImapError extends Error {
  override name = "ImapError";
}

export interface ImapResponse {
  /** Untagged lines ("* 3 EXISTS"), with any literal payloads inlined as Buffers. */
  untagged: { line: string; literals: Buffer[] }[];
  status: "OK" | "NO" | "BAD";
  text: string;
}

/** Quotes a string for IMAP, refusing characters that can't be sent in a quoted string. */
export function quote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new ImapError("Value contains a line break.");
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** "01-Dec-2026" for SEARCH SINCE. */
export function imapDate(d: Date): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${String(d.getUTCDate()).padStart(2, "0")}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

/**
 * Splits a byte stream into IMAP response lines, keeping literals ({n}\r\n then n raw bytes)
 * attached to the line that announced them.
 */
export class ResponseReader {
  private buf = Buffer.alloc(0);
  private current: { line: string; literals: Buffer[] } | null = null;
  private pendingLiteral = 0;

  push(chunk: Buffer): { line: string; literals: Buffer[] }[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: { line: string; literals: Buffer[] }[] = [];
    for (;;) {
      if (this.pendingLiteral > 0) {
        if (this.buf.length < this.pendingLiteral) break;
        this.current?.literals.push(this.buf.subarray(0, this.pendingLiteral));
        this.buf = this.buf.subarray(this.pendingLiteral);
        this.pendingLiteral = 0;
        continue;
      }
      const end = this.buf.indexOf("\r\n");
      if (end < 0) break;
      const text = this.buf.subarray(0, end).toString("latin1");
      this.buf = this.buf.subarray(end + 2);
      if (!this.current) this.current = { line: text, literals: [] };
      else this.current.line += text;
      const literal = /\{(\d+)\}$/.exec(text);
      if (literal) {
        this.pendingLiteral = Number(literal[1]);
        if (this.pendingLiteral === 0) this.current.literals.push(Buffer.alloc(0));
        continue;
      }
      out.push(this.current);
      this.current = null;
    }
    return out;
  }
}

export class ImapClient {
  private readonly reader = new ResponseReader();
  private tag = 0;
  private waiting: ((line: { line: string; literals: Buffer[] }) => void) | null = null;
  private queue: { line: string; literals: Buffer[] }[] = [];
  private closed: Error | null = null;

  private readonly socket: Duplex;

  constructor(socket: Duplex) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      for (const line of this.reader.push(chunk)) this.deliver(line);
    });
    socket.on("error", (err) => this.fail(new ImapError(`Connection error: ${err.message}`)));
    socket.on("close", () => this.fail(new ImapError("Connection closed.")));
  }

  private deliver(line: { line: string; literals: Buffer[] }): void {
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w(line);
    } else this.queue.push(line);
  }

  private fail(err: Error): void {
    this.closed ??= err;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w({ line: `__closed__`, literals: [] });
    }
  }

  private next(timeoutMs: number): Promise<{ line: string; literals: Buffer[] }> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(this.closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting = null;
        reject(new ImapError("The mail server took too long to answer."));
      }, timeoutMs);
      this.waiting = (line) => {
        clearTimeout(timer);
        if (line.line === "__closed__") reject(this.closed ?? new ImapError("Connection closed."));
        else resolve(line);
      };
    });
  }

  /** Waits for the server greeting. */
  async greeting(timeoutMs = 20_000): Promise<void> {
    const first = await this.next(timeoutMs);
    if (!/^\* (OK|PREAUTH)/i.test(first.line)) throw new ImapError("The server did not greet us.");
  }

  /** Sends a command; `display` replaces it in error messages (used to hide the password). */
  async command(cmd: string, display = cmd, timeoutMs = 60_000): Promise<ImapResponse> {
    const tag = `A${++this.tag}`;
    this.socket.write(`${tag} ${cmd}\r\n`);
    const untagged: ImapResponse["untagged"] = [];
    for (;;) {
      const line = await this.next(timeoutMs);
      if (line.line.startsWith(`${tag} `)) {
        const m = /^\S+ (OK|NO|BAD)\s*(.*)$/i.exec(line.line);
        const status = (m?.[1]?.toUpperCase() ?? "BAD") as ImapResponse["status"];
        const res = { untagged, status, text: m?.[2] ?? "" };
        if (status !== "OK") throw new ImapError(`${display.split(" ")[0]} failed: ${res.text}`);
        return res;
      }
      untagged.push(line);
    }
  }

  async login(user: string, password: string): Promise<void> {
    await this.command(`LOGIN ${quote(user)} ${quote(password)}`, "LOGIN");
  }

  /** Opens a mailbox (a Gmail label) read-only. */
  async examine(mailbox: string): Promise<void> {
    await this.command(`EXAMINE ${quote(mailbox)}`);
  }

  async searchSince(since: Date): Promise<number[]> {
    const res = await this.command(`UID SEARCH SINCE ${imapDate(since)}`);
    const line = res.untagged.find((u) => /^\* SEARCH/i.test(u.line))?.line ?? "";
    return line
      .replace(/^\* SEARCH/i, "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter(Number.isInteger);
  }

  /** The raw RFC 822 message, without setting the \Seen flag. */
  async fetchRaw(uid: number): Promise<Buffer | null> {
    const res = await this.command(`UID FETCH ${uid} (BODY.PEEK[])`);
    const hit = res.untagged.find((u) => /FETCH/i.test(u.line) && u.literals.length > 0);
    return hit?.literals[0] ?? null;
  }

  async logout(): Promise<void> {
    try {
      await this.command("LOGOUT", "LOGOUT", 5_000);
    } catch {
      // The server may close before answering; that's fine.
    }
    this.socket.end();
  }
}

export function connectImap(host: string, port: number): Promise<ImapClient> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host }, () =>
      resolve(new ImapClient(socket)),
    );
    socket.once("error", (err) =>
      reject(new ImapError(`Couldn't connect to ${host}: ${err.message}`)),
    );
  });
}
