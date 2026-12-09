import { htmlToText } from "../events/text.ts";

/**
 * Just enough MIME to read a newsletter: headers (folded lines, encoded words), multipart parts,
 * base64 and quoted-printable, common charsets. Prefers text/plain, falls back to HTML as text.
 */

export interface ParsedMessage {
  messageId: string | null;
  subject: string;
  from: string;
  date: Date | null;
  text: string;
}

interface Part {
  headers: Map<string, string>;
  body: Buffer;
}

function decodeCharset(bytes: Buffer, charset: string | undefined): string {
  const cs = (charset ?? "utf-8").toLowerCase().replace(/^"|"$/g, "");
  try {
    return new TextDecoder(cs === "us-ascii" ? "utf-8" : cs).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function decodeQuotedPrintable(text: string): Buffer {
  const soft = text.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < soft.length; i++) {
    const c = soft[i];
    const hex = soft.slice(i + 1, i + 3);
    if (c === "=" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(soft.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/** "=?UTF-8?Q?Story_time?=" and "=?utf-8?B?...?=" in headers. */
export function decodeEncodedWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(
      /=\?([^?]+)\?([QqBb])\?([^?]*)\?=/g,
      (_, charset: string, enc: string, data: string) => {
        const bytes =
          enc.toUpperCase() === "B"
            ? Buffer.from(data, "base64")
            : decodeQuotedPrintable(data.replace(/_/g, " "));
        return decodeCharset(bytes, charset);
      },
    );
}

function splitHead(raw: Buffer): { head: string; body: Buffer } {
  let at = raw.indexOf("\r\n\r\n");
  let sep = 4;
  if (at < 0) {
    at = raw.indexOf("\n\n");
    sep = 2;
  }
  if (at < 0) return { head: raw.toString("latin1"), body: Buffer.alloc(0) };
  return { head: raw.subarray(0, at).toString("latin1"), body: raw.subarray(at + sep) };
}

export function parseHeaders(head: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = head.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    if (!headers.has(name)) headers.set(name, line.slice(i + 1).trim());
  }
  return headers;
}

/** Parameter from a header like `text/html; charset="utf-8"`. */
export function headerParam(value: string | undefined, name: string): string | undefined {
  if (!value) return undefined;
  const m = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*("([^"]*)"|[^;\\s]+)`, "i").exec(value);
  return m ? (m[2] ?? m[1]) : undefined;
}

function decodeBody(part: Part): string {
  const enc = (part.headers.get("content-transfer-encoding") ?? "7bit").toLowerCase();
  const charset = headerParam(part.headers.get("content-type"), "charset");
  let bytes = part.body;
  if (enc === "base64")
    bytes = Buffer.from(part.body.toString("latin1").replace(/\s+/g, ""), "base64");
  else if (enc === "quoted-printable") bytes = decodeQuotedPrintable(part.body.toString("latin1"));
  return decodeCharset(bytes, charset);
}

/** Leaf parts in order, descending into multiparts (and attached messages are skipped). */
function leaves(raw: Buffer, depth = 0): Part[] {
  const { head, body } = splitHead(raw);
  const headers = parseHeaders(head);
  const type = (headers.get("content-type") ?? "text/plain").toLowerCase();
  if (type.startsWith("multipart/") && depth < 8) {
    const boundary = headerParam(headers.get("content-type"), "boundary");
    if (!boundary) return [];
    const marker = `--${boundary}`;
    const text = body.toString("latin1");
    const pieces = text.split(marker).slice(1);
    const parts: Part[] = [];
    for (const piece of pieces) {
      if (piece.startsWith("--")) break;
      const content = piece.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      parts.push(...leaves(Buffer.from(content, "latin1"), depth + 1));
    }
    return parts;
  }
  return [{ headers, body }];
}

export function parseMessage(raw: Buffer): ParsedMessage {
  const { head } = splitHead(raw);
  const headers = parseHeaders(head);
  const parts = leaves(raw);
  const isType = (p: Part, t: string) =>
    (p.headers.get("content-type") ?? "text/plain").toLowerCase().startsWith(t) &&
    !/attachment/i.test(p.headers.get("content-disposition") ?? "");
  const plain = parts.find((p) => isType(p, "text/plain"));
  const html = parts.find((p) => isType(p, "text/html"));
  // HTML usually carries the full newsletter; plain text parts are often a stub ("view in browser").
  const htmlText = html ? (htmlToText(decodeBody(html)) ?? "") : "";
  const plainText = plain ? decodeBody(plain).trim() : "";
  const text = htmlText.length > plainText.length * 1.2 ? htmlText : plainText || htmlText;
  const dateHeader = headers.get("date");
  const date = dateHeader ? new Date(dateHeader) : null;
  return {
    messageId: headers.get("message-id")?.replace(/[<>]/g, "") ?? null,
    subject: decodeEncodedWords(headers.get("subject") ?? ""),
    from: decodeEncodedWords(headers.get("from") ?? ""),
    date: date && !Number.isNaN(date.getTime()) ? date : null,
    text: text.replace(/\n{3,}/g, "\n\n").trim(),
  };
}
