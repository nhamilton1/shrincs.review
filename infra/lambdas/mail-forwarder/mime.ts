// Pure RFC 5322 header rewriting for the mail forwarder (ADR 5082). The body (every MIME part and attachment) is
// passed through byte for byte; only the top-level header block is rewritten. Headers are handled as latin1 so
// 8-bit bytes survive unchanged.

export interface Header {
  /** Lower-case field name. */
  name: string;
  /** The whole field as received, folding included, without the final line break. */
  raw: string;
  /** Unfolded value (after the colon, trimmed). */
  value: string;
}

export interface ParsedMessage {
  headers: Header[];
  /** Line break used by the header block ("\r\n" or "\n"). */
  eol: string;
  /** Everything after the blank line that ends the header block (may be empty). */
  body: Buffer;
}

/** Remove CR bytes that are not part of a CRLF line ending. */
function stripBareCr(s: string): string {
  return s.replace(/\r(?!\n)/g, "");
}

/** Normalize one header line after line splitting: drop trailing CR bytes, replace any other CR with a space. */
function normalizeHeaderLine(line: string): string {
  return line.replace(/\r+$/, "").replace(/\r/g, " ");
}

/** Collapse any line breaks in a header value fragment into single spaces. */
function unfoldToLine(s: string): string {
  return s.replace(/[ \t]*[\r\n]+[ \t]*/g, " ");
}

/** Split a raw message into its header fields and body. A message without a blank line is all headers. */
export function parseMessage(raw: Buffer): ParsedMessage {
  const text = raw.toString("latin1");
  const crlf = text.indexOf("\r\n\r\n");
  const lf = text.indexOf("\n\n");
  let headEnd: number;
  let sepLen: number;
  if (crlf >= 0 && (lf < 0 || crlf < lf)) {
    headEnd = crlf;
    sepLen = 4;
  } else if (lf >= 0) {
    headEnd = lf;
    sepLen = 2;
  } else {
    headEnd = text.length;
    sepLen = 0;
  }
  const head = text.slice(0, headEnd);
  const eol = head.includes("\r\n") || sepLen === 4 ? "\r\n" : "\n";
  // Normalize line endings and bare CR bytes while parsing so no lone `\r` survives parsing or re-serialization (SEC-32).
  // Accumulate folded continuation lines in arrays and join once (O(N)) to avoid quadratic string reallocation DoS.
  const lines = head.split(/\r?\n/).map(normalizeHeaderLine);
  const acc: Array<{ name: string; rawParts: string[]; valueParts: string[] }> = [];
  for (const line of lines) {
    if (line === "") continue;
    const last = acc[acc.length - 1];
    if ((line.startsWith(" ") || line.startsWith("\t")) && last) {
      last.rawParts.push(line);
      const trimmed = line.trim();
      if (trimmed.length > 0) last.valueParts.push(trimmed);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue; // not a header field (mbox "From " line, garbage): dropped
    const initVal = line.slice(colon + 1).trim();
    acc.push({
      name: line.slice(0, colon).trim().toLowerCase(),
      rawParts: [line],
      valueParts: initVal.length > 0 ? [initVal] : [],
    });
  }
  const headers: Header[] = acc.map((h) => ({
    name: h.name,
    raw: h.rawParts.join(eol),
    value: h.valueParts.join(" "),
  }));
  const body = sepLen === 0 ? Buffer.alloc(0) : raw.subarray(Buffer.byteLength(text.slice(0, headEnd + sepLen), "latin1"));
  return { headers, eol, body };
}

/**
 * Fields removed before re-sending. They either break or contradict the new SES signature and envelope
 * (DKIM/ARC signatures, Return-Path, Sender, Message-ID, SES receipt headers), are replaced (From, Reply-To),
 * or would leak the recipient's real address back to the sender (read-receipt requests).
 */
const DROP = new Set([
  "return-path",
  "sender",
  "from",
  "reply-to",
  "message-id",
  "resent-from",
  "resent-sender",
  "resent-to",
  "resent-cc",
  "resent-bcc",
  "resent-reply-to",
  "resent-message-id",
  "dkim-signature",
  "domainkey-signature",
  "arc-seal",
  "arc-message-signature",
  "arc-authentication-results",
  "authentication-results",
  "bcc",
  "errors-to",
  "return-receipt-to",
  "disposition-notification-to",
  "x-confirm-reading-to",
  "content-length",
]);

function dropped(name: string): boolean {
  return DROP.has(name) || name.startsWith("x-ses-") || name.startsWith("x-shrincs-");
}

/** First address in a From/Reply-To value: `<a@b>` if present, else the first bare `a@b`. */
export function firstAddress(value: string): string | undefined {
  const angle = /<\s*([^<>\s@]+@[^<>\s@]+)\s*>/.exec(value);
  const bare = angle ? undefined : /([^\s<>"(),;:@]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/.exec(value);
  const address = angle?.[1] ?? bare?.[1];
  // Printable ASCII only: the address goes into a header written as latin1, where a code unit above U+00FF keeps
  // only its low byte (U+010D becomes CR, U+010A LF) and would start a header of the sender's choosing.
  return address !== undefined && /^[\x21-\x7e]+$/.test(address) ? address : undefined;
}

/** Printable ASCII only, without the characters that end or escape a quoted string. */
function quotable(s: string): string {
  return s.replace(/[^\x20-\x7e]/g, "").replace(/["\\]/g, "").trim();
}

/** RFC 2047 B-encoding for a header text when it is not plain printable ASCII. */
export function encodeWord(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  return `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;
}

export interface RewriteOptions {
  /** The forwarder's own address (envelope sender and From address). */
  forwardFrom: string;
  /** Display name suffix, e.g. "via shrincs.review". */
  via: string;
  /** Fallback Reply-To when the message has no From (the SES envelope sender). */
  envelopeSender?: string;
  /** Prepended to the Subject (e.g. "[SPAM] "). */
  subjectPrefix?: string;
  /** Extra trace fields, added after the new From/Reply-To. Values must be ASCII. */
  extra?: Record<string, string>;
}

export interface Rewritten {
  raw: Buffer;
  /** The original sender address, if one was found. */
  originalFrom?: string;
  /** The Reply-To value written (raw text), if any. */
  replyTo?: string;
}

/**
 * Rewrite a received message so SES will send it as the forwarder: new From (the forwarder, with the original
 * address in the display name), Reply-To = the original Reply-To if present, else the original From, else the
 * envelope sender. Subject, Date, To, Cc, MIME structure and body are kept.
 */
export function rewriteForForward(raw: Buffer, opts: RewriteOptions): Rewritten {
  const msg = parseMessage(raw);
  const get = (n: string) => msg.headers.find((h) => h.name === n);
  const from = get("from");
  const replyTo = get("reply-to");
  const originalFrom = (from && firstAddress(from.value)) ?? (opts.envelopeSender && firstAddress(opts.envelopeSender));
  const headerTail = (h: Header) => unfoldToLine(h.raw.slice(h.raw.indexOf(":") + 1));
  const replyValue = replyTo?.value && firstAddress(replyTo.value) ? headerTail(replyTo).trim() : from?.value && firstAddress(from.value) ? headerTail(from).trim() : originalFrom;
  const display = quotable(`${originalFrom ?? "unknown sender"} ${opts.via}`);
  const out: string[] = [`From: "${display}" <${opts.forwardFrom}>`];
  if (replyValue) out.push(`Reply-To: ${replyValue}`);
  const oldId = get("message-id");
  if (oldId) out.push(`X-Original-Message-ID: ${quotable(oldId.value)}`);
  for (const [k, v] of Object.entries(opts.extra ?? {})) out.push(`${k}: ${quotable(v)}`);
  const subjectPrefix = opts.subjectPrefix ? unfoldToLine(opts.subjectPrefix) : undefined;
  let sawSubject = false;
  for (const h of msg.headers) {
    if (dropped(h.name)) continue;
    if (h.name === "subject") {
      // RFC 5322 §3.6 allows at most one Subject header; drop duplicates so a second Subject cannot hide subjectPrefix.
      if (sawSubject) continue;
      sawSubject = true;
      if (subjectPrefix) {
        out.push(`Subject: ${subjectPrefix}${headerTail(h).replace(/^[ \t]+/, "")}`);
        continue;
      }
    }
    out.push(h.raw);
  }
  if (subjectPrefix && !sawSubject) out.push(`Subject: ${subjectPrefix.trim()}`);
  const head = Buffer.from(out.map(stripBareCr).join(msg.eol) + msg.eol + msg.eol, "latin1");
  return { raw: Buffer.concat([head, msg.body]), originalFrom, replyTo: replyValue };
}

/** RFC 5322 date (UTC). */
export function rfc5322Date(d: Date): string {
  return d.toUTCString().replace(/GMT$/, "+0000");
}

/** A short text/plain notice (used when the original cannot be forwarded). */
export function noticeMessage(opts: { from: string; to: string; replyTo?: string; subject: string; text: string; date: Date }): Buffer {
  const body = Buffer.from(opts.text, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const replyTo = opts.replyTo ? unfoldToLine(opts.replyTo) : undefined;
  const lines = [
    `From: "shrincs.review mail forwarder" <${opts.from}>`,
    `To: <${opts.to}>`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${encodeWord(opts.subject)}`,
    `Date: ${rfc5322Date(opts.date)}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n${body}\r\n`, "latin1");
}
