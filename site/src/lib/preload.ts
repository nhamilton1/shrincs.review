// The repo content the site build (scripts/site/build.ts) parses once under Bun and hands to every Astro worker.
// It is written one record per line, so neither side ever holds the whole repo as one string: V8 caps a string at
// 0x1fffffe8 characters (about 512 MiB), and the repo as one JSON text passed that on 2026-12-16, failing every build
// with "Cannot create a string longer than 0x1fffffe8 characters".
// Format v3 spools record bodies >= 64 UTF-8 bytes into a companion `<path>.bodies` binary file, replacing them with
// `[offset, byteLen]` tuples in JSONL. Workers stream JSONL in 8 MiB chunks and attach enumerable lazy getters backed
// by `readSync` on the open `.bodies` fd, avoiding both the 1+ GiB `readFileSync` spike and 500+ MiB heap retention.
import { closeSync, existsSync, openSync, readSync, writeSync } from "node:fs";

export const PRELOAD_FORMAT = "shrincs-preloaded-repo/3";
const NEWLINE = 0x0a;
const FLUSH_CHARS = 8 * 1024 * 1024;
const FLUSH_BODY_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 8 * 1024 * 1024;
export const INLINE_BODY_MAX_BYTES = 64;

export interface PreloadedAskMentions {
  findings: string[];
  tasks: string[];
  graveyard: string[];
}
export type PreloadedAskMentionsIndex = Record<string, PreloadedAskMentions>;

export interface WritePreloadOptions {
  askMentionsIndex?: PreloadedAskMentionsIndex;
}

interface AskScanRecord {
  data: object;
  body: string;
}

interface AskScanFindingBundle {
  finding: AskScanRecord;
  reviews: AskScanRecord[];
}

export interface AskScanRepo {
  findings: AskScanFindingBundle[];
  tasks: AskScanRecord[];
  graveyard: AskScanRecord[];
}

/** Pre-scans record metadata and bodies for `ASK-nnnnnn` mentions (computed once under Bun during preload). */
export function computeAskMentionsIndex(repo: AskScanRepo): PreloadedAskMentionsIndex {
  const map = new Map<string, { findings: Set<string>; tasks: Set<string>; graveyard: Set<string> }>();
  const re = /\bASK-\d{6,}\b/g;
  const touch = (askId: string, bucket: "findings" | "tasks" | "graveyard", recId: string) => {
    let entry = map.get(askId);
    if (!entry) {
      entry = { findings: new Set(), tasks: new Set(), graveyard: new Set() };
      map.set(askId, entry);
    }
    entry[bucket].add(recId);
  };
  const scan = (text: unknown, bucket: "findings" | "tasks" | "graveyard", recId: string) => {
    if (typeof text !== "string" || !text.includes("ASK-")) return;
    for (const m of text.matchAll(re)) touch(m[0], bucket, recId);
  };
  for (const b of repo.findings) {
    const fd = b.finding.data as Record<string, unknown>;
    const id = String(fd.id ?? "");
    scan(fd.summary, "findings", id);
    scan(fd.prior_art, "findings", id);
    scan(fd.evidence, "findings", id);
    scan(b.finding.body, "findings", id);
    for (const r of b.reviews) scan(r.body, "findings", id);
  }
  for (const t of repo.tasks) {
    const td = t.data as Record<string, unknown>;
    const id = String(td.id ?? "");
    scan(td.title, "tasks", id);
    scan(td.summary, "tasks", id);
    scan(t.body, "tasks", id);
  }
  for (const g of repo.graveyard) {
    const gd = g.data as Record<string, unknown>;
    const id = String(gd.id ?? "");
    scan(gd.title, "graveyard", id);
    scan(gd.summary, "graveyard", id);
    scan(g.body, "graveyard", id);
  }
  const out: PreloadedAskMentionsIndex = {};
  for (const [k, v] of map) {
    out[k] = {
      findings: [...v.findings].sort(),
      tasks: [...v.tasks].sort(),
      graveyard: [...v.graveyard].sort(),
    };
  }
  return out;
}

interface Header {
  format: string;
  /** Fields of the repo object that are arrays; each element follows as its own `[field, element]` line. */
  arrays: string[];
  /** Every other field, as is (plus optional precomputed indexes such as `askMentionsIndex`). */
  scalars: Record<string, unknown>;
}

function bodiesPathFor(path: string): string {
  return `${path}.bodies`;
}

function spoolItem(item: unknown, writeBody: (s: string) => [number, number]): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  const rec = item as Record<string, unknown>;
  if (typeof rec.body === "string") {
    const byteLen = Buffer.byteLength(rec.body, "utf8");
    if (byteLen >= INLINE_BODY_MAX_BYTES) {
      return { ...rec, body: writeBody(rec.body) };
    }
    return rec;
  }
  if (rec.finding && typeof rec.finding === "object" && !Array.isArray(rec.finding)) {
    const out: Record<string, unknown> = { ...rec };
    out.finding = spoolItem(rec.finding, writeBody);
    if (Array.isArray(rec.reviews)) out.reviews = rec.reviews.map((r) => spoolItem(r, writeBody));
    if (Array.isArray(rec.decisions)) out.decisions = rec.decisions.map((d) => spoolItem(d, writeBody));
    if (rec.withdrawal && typeof rec.withdrawal === "object") out.withdrawal = spoolItem(rec.withdrawal, writeBody);
    return out;
  }
  return item;
}

function isBodyRef(v: unknown): v is [number, number] {
  return (
    Array.isArray(v) &&
    v.length === 2 &&
    typeof v[0] === "number" &&
    typeof v[1] === "number" &&
    Number.isInteger(v[0]) &&
    Number.isInteger(v[1]) &&
    v[0] >= 0 &&
    v[1] >= 0
  );
}

function hydrateItem(item: unknown, bodiesFd: number | null, bodiesPath: string): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const rec = item as Record<string, unknown>;
  if ("body" in rec) {
    if (typeof rec.body === "string") {
      Object.defineProperty(rec, "bodyBytes", {
        value: Buffer.byteLength(rec.body, "utf8"),
        enumerable: false,
        configurable: true,
      });
      return false;
    }
    if (isBodyRef(rec.body)) {
      const [offset, byteLen] = rec.body;
      if (bodiesFd === null) {
        throw new Error(`${bodiesPath}: missing bodies spool file for spooled record body`);
      }
      const fd = bodiesFd;
      Object.defineProperty(rec, "body", {
        get() {
          if (byteLen === 0) return "";
          const buf = Buffer.allocUnsafe(byteLen);
          let got = 0;
          while (got < byteLen) {
            const n = readSync(fd, buf, got, byteLen - got, offset + got);
            if (n <= 0) {
              throw new Error(`${bodiesPath}: unexpected EOF reading body at offset ${offset} (${byteLen} bytes)`);
            }
            got += n;
          }
          return buf.toString("utf8");
        },
        enumerable: true,
        configurable: true,
      });
      Object.defineProperty(rec, "bodyBytes", {
        value: byteLen,
        enumerable: false,
        configurable: true,
      });
      return true;
    }
    return false;
  }
  if (rec.finding && typeof rec.finding === "object" && !Array.isArray(rec.finding)) {
    let usedBodies = hydrateItem(rec.finding, bodiesFd, bodiesPath);
    if (Array.isArray(rec.reviews)) {
      for (const r of rec.reviews) if (hydrateItem(r, bodiesFd, bodiesPath)) usedBodies = true;
    }
    if (Array.isArray(rec.decisions)) {
      for (const d of rec.decisions) if (hydrateItem(d, bodiesFd, bodiesPath)) usedBodies = true;
    }
    if (rec.withdrawal && typeof rec.withdrawal === "object") {
      if (hydrateItem(rec.withdrawal, bodiesFd, bodiesPath)) usedBodies = true;
    }
    return usedBodies;
  }
  return false;
}

/** Writes `repo` to `path` (JSONL) and spools record bodies >= 64 UTF-8 bytes into `<path>.bodies`. */
export function writePreloadedRepo(path: string, repo: object, opts?: WritePreloadOptions): void {
  const arrays: string[] = [];
  const scalars: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(repo)) {
    if (Array.isArray(v)) arrays.push(k);
    else scalars[k] = v;
  }
  if (opts?.askMentionsIndex !== undefined) {
    scalars.askMentionsIndex = opts.askMentionsIndex;
  }

  const bodiesPath = bodiesPathFor(path);
  let fd: number | null = null;
  let bodiesFd: number | null = null;
  try {
    fd = openSync(path, "w");
    bodiesFd = openSync(bodiesPath, "w");
    const header: Header = { format: PRELOAD_FORMAT, arrays, scalars };
    writeSync(fd, `${JSON.stringify(header)}\n`);

    let pending: string[] = [];
    let size = 0;
    const flush = (): void => {
      if (pending.length === 0) return;
      writeSync(fd!, pending.join(""));
      pending = [];
      size = 0;
    };

    let bodyOffset = 0;
    let bodyChunks: Buffer[] = [];
    let bodyPendingBytes = 0;
    const flushBodies = (): void => {
      if (bodyChunks.length === 0) return;
      writeSync(bodiesFd!, bodyChunks.length === 1 ? bodyChunks[0]! : Buffer.concat(bodyChunks, bodyPendingBytes));
      bodyChunks = [];
      bodyPendingBytes = 0;
    };
    const writeBody = (s: string): [number, number] => {
      const buf = Buffer.from(s, "utf8");
      const off = bodyOffset;
      const len = buf.byteLength;
      bodyOffset += len;
      if (len > 0) {
        bodyChunks.push(buf);
        bodyPendingBytes += len;
        if (bodyPendingBytes >= FLUSH_BODY_BYTES) flushBodies();
      }
      return [off, len];
    };

    for (const k of arrays) {
      for (const item of (repo as Record<string, unknown[]>)[k]!) {
        const spooled = spoolItem(item, writeBody);
        // JSON.stringify escapes every newline inside strings, so each record stays on one line.
        const line = `${JSON.stringify([k, spooled])}\n`;
        pending.push(line);
        size += line.length;
        if (size >= FLUSH_CHARS) flush();
      }
    }
    flush();
    flushBodies();
  } finally {
    try {
      if (bodiesFd !== null) closeSync(bodiesFd);
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }
}

function forEachLine(fd: number, onLine: (line: string) => void): void {
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let carry: Buffer = Buffer.alloc(0);
  for (;;) {
    const bytesRead = readSync(fd, chunk, 0, READ_CHUNK_BYTES, null);
    if (bytesRead === 0) break;
    const data = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
    let start = 0;
    for (;;) {
      const nl = data.indexOf(NEWLINE, start);
      if (nl === -1) break;
      onLine(data.toString("utf8", start, nl));
      start = nl + 1;
    }
    carry = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0);
  }
  if (carry.length > 0) {
    onLine(carry.toString("utf8"));
  }
}

/** Streams a preloaded v3 JSONL file in 8 MiB chunks and attaches lazy `.bodies` getters to spooled records. */
export function readPreloadedRepo<T>(path: string): T {
  const bodiesPath = bodiesPathFor(path);
  let jsonlFd: number | null = null;
  let bodiesFd: number | null = null;
  let keepBodiesFd = false;
  let ok = false;
  try {
    jsonlFd = openSync(path, "r");
    bodiesFd = existsSync(bodiesPath) ? openSync(bodiesPath, "r") : null;
    let headerParsed = false;
    let out: Record<string, unknown> = {};
    const lists = new Map<string, unknown[]>();

    forEachLine(jsonlFd, (line) => {
      if (!headerParsed) {
        headerParsed = true;
        const header = JSON.parse(line) as Partial<Header>;
        if (!header || header.format !== PRELOAD_FORMAT || !Array.isArray(header.arrays)) {
          throw new Error(`${path}: not a ${PRELOAD_FORMAT} file`);
        }
        out = { ...header.scalars };
        for (const k of header.arrays) {
          const list: unknown[] = [];
          lists.set(k, list);
          out[k] = list;
        }
        return;
      }
      if (line === "") return;
      const [k, item] = JSON.parse(line) as [string, unknown];
      const list = lists.get(k);
      if (!list) throw new Error(`${path}: record for undeclared field ${JSON.stringify(k)}`);
      if (hydrateItem(item, bodiesFd, bodiesPath)) keepBodiesFd = true;
      list.push(item);
    });

    if (!headerParsed) {
      throw new Error(`${path}: not a ${PRELOAD_FORMAT} file`);
    }
    ok = true;
    return out as T;
  } finally {
    try {
      if (jsonlFd !== null) closeSync(jsonlFd);
    } finally {
      if (bodiesFd !== null && (!ok || !keepBodiesFd)) {
        closeSync(bodiesFd);
      }
    }
  }
}
