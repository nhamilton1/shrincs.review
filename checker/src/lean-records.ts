// Parsed records for a long-lived process that reloads the same checkout every few minutes (the API's content sync).
// About 62,000 records are on main and a sync usually adds a dozen. Loading every tree from scratch kept two full copies
// in memory during each import, and the Markdown bodies, which few requests read, were ~70% of each copy
// (2026-12-15: 865 MB of live heap per copy, 268 MB without bodies). This cache:
//   - returns the same frozen record object for a file whose text did not change since the previous load, so a new tree
//     costs only its changed files and callers can memoize per-record work by object identity;
//   - keeps a SHA-256 of each file's text instead of the text;
//   - keeps bodies in an unlinked append-only spool file. `record.body` is still an enumerable string property, read from
//     the file (normally the page cache) on access. Spooled bytes never change, so a record of an older tree stays readable
//     after its checkout directory is pruned. The file is freed by `close()`, when the process exits, or once nothing can
//     read the spool any more (a spool replaced by `adopt`).
//
// Prebuilt base snapshots (infra/lambdas/hygiene/base-snapshots.ts) copy a cache's entries and the spooled bodies they
// point at into a stored snapshot, and later `adopt` them into another process's cache with a new spool. For that the
// cache keeps where each entry's body lies in its spool, and `withBodyReadsSuppressed` lets the snapshot serializer read
// every record without pulling its body into the serialized graph.
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { FrontMatterError } from "./frontmatter.ts";
import type { RecordFile } from "./model.ts";
import { deepFreeze, RecordCache } from "./record-cache.ts";

const BUFFER_BYTES = 1 << 20;
/** Largest single read or write on the spool file (Node refuses one fs call over 2 GiB). */
const SPOOL_IO_BYTES = 1 << 30;

let bodyReadsSuppressed = 0;
let suppressedBodyReads = 0;

/**
 * Runs `f` with every spooled body read answering "" instead of touching the spool, and returns how many reads it
 * answered that way. Used while serializing a graph of spool-backed records: the serializer reads each record's
 * `body` getter, and the bodies travel in the snapshot's own spool section instead.
 */
export function withBodyReadsSuppressed<T>(f: () => T): { value: T; suppressedReads: number } {
  const before = suppressedBodyReads;
  bodyReadsSuppressed++;
  try {
    const value = f();
    return { value, suppressedReads: suppressedBodyReads - before };
  } finally {
    bodyReadsSuppressed--;
  }
}

/**
 * Closes the file of a spool nothing can read any more. Its file has no name, so its disk space (over 1 GB for a
 * restored base's bodies) is only freed when the descriptor closes; a spool that `close()` closed is unregistered
 * first, so a descriptor is never closed twice.
 */
const unreachableSpools = new FinalizationRegistry<number>((fd) => {
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
});

/** Append-only text store in a file that has no name once opened. */
export class TextSpool {
  private readonly fd: number;
  private flushed = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private closed = false;

  constructor(dir: string) {
    const tmp = mkdtempSync(join(dir, ".bodies-"));
    try {
      this.fd = openSync(join(tmp, "spool"), "wx+", 0o600);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    unreachableSpools.register(this, this.fd, this);
  }

  get bytes(): number {
    return this.flushed + this.pendingBytes;
  }

  /** Append `text` and return a reader for it. */
  append(text: string): () => string {
    return this.appendLocated(text).read;
  }

  /** Append already UTF-8 encoded bytes and return a reader for them. */
  appendBytes(bytes: Uint8Array): () => string {
    return this.appendBytesLocated(bytes).read;
  }

  /** `append`, also returning where the text lies in the spool. */
  appendLocated(text: string): { at: number; length: number; read: () => string } {
    if (text === "") return { at: this.bytes, length: 0, read: () => "" };
    return this.push(Buffer.from(text, "utf8"));
  }

  /** `appendBytes`, also returning where the bytes lie in the spool. */
  appendBytesLocated(bytes: Uint8Array): { at: number; length: number; read: () => string } {
    const length = bytes.byteLength;
    if (length === 0) return { at: this.bytes, length: 0, read: () => "" };
    return this.push(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, length));
  }

  private push(buf: Buffer): { at: number; length: number; read: () => string } {
    const at = this.bytes;
    const length = buf.length;
    this.pending.push(buf);
    this.pendingBytes += length;
    if (this.pendingBytes >= BUFFER_BYTES) this.flush();
    return { at, length, read: this.reader(at, length) };
  }

  /** A reader for `length` bytes at `at` (both from `appendLocated`, or from bytes written with `appendRaw`). */
  reader(at: number, length: number): () => string {
    if (length === 0) return () => "";
    return () => this.read(at, length);
  }

  /** Appends raw bytes (a snapshot's body section) and returns the offset they start at. */
  appendRaw(bytes: Uint8Array): number {
    const at = this.bytes;
    this.push(Buffer.isBuffer(bytes) ? Buffer.from(bytes) : Buffer.from(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
    return at;
  }

  flush(): void {
    if (this.pendingBytes === 0) return;
    const all = Buffer.concat(this.pending, this.pendingBytes);
    // Nothing is dropped from `pending` until it is all on disk: after a failed write (ENOSPC) the next flush rewrites
    // the same range, and readers of already flushed text are unaffected.
    for (let done = 0; done < all.length;) done += writeSync(this.fd, all, done, Math.min(SPOOL_IO_BYTES, all.length - done), this.flushed + done);
    this.flushed += all.length;
    this.pending = [];
    this.pendingBytes = 0;
  }

  /** Copies `length` spooled bytes at `at` into `target` at `offset` (raw bytes, no decoding). */
  readInto(at: number, length: number, target: Buffer, offset = 0): void {
    if (at + length > this.flushed) this.flush();
    for (let done = 0; done < length;) {
      const n = readSync(this.fd, target, offset + done, Math.min(SPOOL_IO_BYTES, length - done), at + done);
      if (n === 0) throw new Error(`record body spool ended at ${at + done}, expected ${at + length}`);
      done += n;
    }
  }

  private read(at: number, length: number): string {
    if (bodyReadsSuppressed > 0) {
      suppressedBodyReads++;
      return "";
    }
    const buf = Buffer.allocUnsafe(length);
    this.readInto(at, length, buf);
    return buf.toString("utf8");
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    unreachableSpools.unregister(this);
    closeSync(this.fd);
  }
}

interface LeanEntry {
  digest: string;
  rec?: RecordFile<unknown>;
  error?: Error;
  seen: number;
  /** Where the record's body lies in the cache's current spool (0/0 for an empty body or a parse error). */
  at: number;
  length: number;
}

/** A parse error of a cached entry, as kept in a snapshot (only its message is ever read). */
export interface LeanEntryError {
  name: string;
  message: string;
  path?: string;
}

/**
 * The cache's entries at one moment, for a base snapshot: every live path with its content digest, its record (or
 * parse error) and where its body lies in `spool`. Spooled bytes never change, so the table stays readable after the
 * cache moves on.
 */
export interface LeanRecordTable {
  readonly spool: TextSpool;
  readonly paths: string[];
  readonly digests: string[];
  readonly recs: (RecordFile<unknown> | null)[];
  readonly errors: (LeanEntryError | null)[];
  readonly at: number[];
  readonly length: number[];
}

function entryError(e: Error): LeanEntryError {
  const out: LeanEntryError = { name: e instanceof FrontMatterError ? "FrontMatterError" : e.name, message: e.message };
  if (e instanceof FrontMatterError) out.path = e.path;
  return out;
}

function rebuildError(e: LeanEntryError): Error {
  const error = new Error(e.message);
  if (e.name === "FrontMatterError") {
    Object.setPrototypeOf(error, FrontMatterError.prototype);
    Object.defineProperty(error, "path", { value: e.path ?? "", enumerable: true });
  } else if (e.name !== "Error") {
    error.name = e.name;
  }
  return error;
}

/**
 * Turns a deserialized record (`{path, data, body}`, not frozen, body empty) back into a cache record in place: the
 * body becomes a getter reading `length` bytes at `at` of `spool`, and the record is frozen. Its identity is kept, so
 * every reference to it in the restored graph sees the same record.
 */
export function reattachSpooledRecord(rec: Record<string, unknown>, spool: TextSpool, at: number, length: number): RecordFile<unknown> {
  const read = spool.reader(at, length);
  delete rec.body;
  Object.defineProperty(rec, "body", { get: read, enumerable: true, configurable: false });
  deepFreeze(rec.data);
  return Object.freeze(rec) as unknown as RecordFile<unknown>;
}

export class LeanRecordCache extends RecordCache {
  private entries = new Map<string, LeanEntry>();
  /**
   * Spools replaced by `adopt` are not kept here: records of older trees may still read them, and once none can, the
   * spool is collected and its file closed (`unreachableSpools`), freeing its disk space.
   */
  private spool: TextSpool;
  private generation = 0;

  /** @param dir Directory on a real disk (not tmpfs) for the body spool. */
  constructor(private readonly dir: string) {
    super();
    this.spool = new TextSpool(dir);
  }

  override beginLoad(): void {
    this.generation++;
  }

  /** Call only after a complete load: files the tree no longer has are forgotten. */
  override endLoad(): void {
    for (const [path, e] of this.entries) if (e.seen !== this.generation) this.entries.delete(path);
    this.stats.files = this.entries.size;
    this.spool.flush();
  }

  /** Forget one path after an incremental base advance deleted it (without beginning/ending a full load). */
  delete(path: string): void {
    this.entries.delete(path);
    this.stats.files = this.entries.size;
  }

  override record<F>(path: string, text: string, parse: () => RecordFile<F>): RecordFile<F> {
    const digest = createHash("sha256").update(text).digest("base64");
    const known = this.entries.get(path);
    if (known && known.digest === digest) {
      known.seen = this.generation;
      this.stats.hits++;
      if (known.error) throw known.error;
      return known.rec as RecordFile<F>;
    }
    this.stats.misses++;
    const entry: LeanEntry = { digest, seen: this.generation, at: 0, length: 0 };
    let parsed: RecordFile<F>;
    try {
      parsed = parse();
    } catch (error) {
      entry.error = error as Error;
      this.entries.set(path, entry);
      this.stats.files = this.entries.size;
      throw error;
    }
    const body = this.spool.appendLocated(parsed.body);
    const read = body.read;
    entry.at = body.at;
    entry.length = body.length;
    const rec: RecordFile<F> = Object.freeze({ path: parsed.path, data: deepFreeze(parsed.data), get body() { return read(); } });
    entry.rec = rec as RecordFile<unknown>;
    this.entries.set(path, entry);
    this.stats.files = this.entries.size;
    return rec;
  }

  /**
   * Byte-oriented variant of `record`: hashes the raw UTF-8 bytes for the identity check (identical to hashing the
   * decoded text for valid UTF-8) and has the parser return the body as bytes, so a load never decodes or re-encodes
   * Markdown bodies that stay in the spool until read.
   */
  recordBytes<F>(path: string, bytes: Uint8Array, parse: () => { data: F; body: Uint8Array }): RecordFile<F> {
    const digest = createHash("sha256").update(bytes).digest("base64");
    const known = this.entries.get(path);
    if (known && known.digest === digest) {
      known.seen = this.generation;
      this.stats.hits++;
      if (known.error) throw known.error;
      return known.rec as RecordFile<F>;
    }
    this.stats.misses++;
    const entry: LeanEntry = { digest, seen: this.generation, at: 0, length: 0 };
    let parsed: { data: F; body: Uint8Array };
    try {
      parsed = parse();
    } catch (error) {
      entry.error = error as Error;
      this.entries.set(path, entry);
      this.stats.files = this.entries.size;
      throw error;
    }
    const body = this.spool.appendBytesLocated(parsed.body);
    const read = body.read;
    entry.at = body.at;
    entry.length = body.length;
    const rec: RecordFile<F> = Object.freeze({ path, data: deepFreeze(parsed.data), get body() { return read(); } });
    entry.rec = rec as RecordFile<unknown>;
    this.entries.set(path, entry);
    this.stats.files = this.entries.size;
    return rec;
  }

  /** The live entries and where their bodies lie, for a base snapshot. Arrays only: no record is copied. */
  exportTable(): LeanRecordTable {
    this.spool.flush();
    const table: LeanRecordTable = { spool: this.spool, paths: [], digests: [], recs: [], errors: [], at: [], length: [] };
    for (const [path, e] of this.entries) {
      table.paths.push(path);
      table.digests.push(e.digest);
      table.recs.push(e.rec ?? null);
      table.errors.push(e.error ? entryError(e.error) : null);
      table.at.push(e.at);
      table.length.push(e.length);
    }
    return table;
  }

  /** A new, empty spool beside this cache's, for a snapshot's bodies before they are adopted. */
  newSpool(): TextSpool {
    return new TextSpool(this.dir);
  }

  /**
   * Replaces every entry with a restored table whose records already read their bodies from `spool` (see
   * `reattachSpooledRecord`): the cache then holds exactly what a full load of that tree leaves, as if the tree had just
   * been loaded. The previous spool stays open while older records can still read it, and is closed once they are
   * collected.
   */
  adopt(table: Omit<LeanRecordTable, "spool">, spool: TextSpool): void {
    const n = table.paths.length;
    if (table.digests.length !== n || table.recs.length !== n || table.errors.length !== n || table.at.length !== n || table.length.length !== n) {
      throw new Error("lean record table: column lengths differ");
    }
    const generation = this.generation + 1;
    const entries = new Map<string, LeanEntry>();
    for (let i = 0; i < n; i++) {
      const rec = table.recs[i];
      const error = table.errors[i];
      if ((rec === null) === (error === null)) throw new Error("lean record table: an entry needs a record or an error");
      const entry: LeanEntry = { digest: table.digests[i]!, seen: generation, at: table.at[i]!, length: table.length[i]! };
      if (rec) entry.rec = rec;
      else entry.error = rebuildError(error!);
      entries.set(table.paths[i]!, entry);
    }
    this.generation = generation;
    this.entries = entries;
    this.spool = spool;
    this.stats.files = entries.size;
  }

  override clear(): void {
    super.clear();
    this.entries.clear();
    // A fresh spool: the old file still holds every body of the cleared entries, and a rebuild after clear() (a failed
    // snapshot restore falls back to one) would otherwise append all of them again (over 1 GB of /tmp each time).
    // Records taken before clear() keep reading from the old spool through their readers; `unreachableSpools` closes
    // its file once none is left.
    this.spool = new TextSpool(this.dir);
  }

  /** Release the spool. Bodies of records from this cache can no longer be read. */
  close(): void {
    this.entries.clear();
    this.spool.close();
  }

  /** How many paths the cache holds (0 on a cold instance). */
  get size(): number {
    return this.entries.size;
  }
}

/** True when `rec` came from a cache that shares frozen records, so its content can never change. */
export function isSharedRecord(rec: { data: unknown }): boolean {
  return Object.isFrozen(rec) && Object.isFrozen(rec.data);
}
