// Parsed records for a long-lived process that reloads the same checkout every few minutes (the API's content sync).
// About 62,000 records are on main and a sync usually adds a dozen. Loading every tree from scratch kept two full copies
// in memory during each import, and the Markdown bodies, which few requests read, were ~70% of each copy
// (2026-12-15: 865 MB of live heap per copy, 268 MB without bodies). This cache:
//   - returns the same frozen record object for a file whose text did not change since the previous load, so a new tree
//     costs only its changed files and callers can memoize per-record work by object identity;
//   - keeps a SHA-256 of each file's text instead of the text;
//   - keeps bodies in an unlinked append-only spool file. `record.body` is still an enumerable string property, read from
//     the file (normally the page cache) on access. Spooled bytes never change, so a record of an older tree stays readable
//     after its checkout directory is pruned. The file is freed when the process exits.
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { RecordFile } from "./model.ts";
import { deepFreeze, RecordCache } from "./record-cache.ts";

const BUFFER_BYTES = 1 << 20;

/** Append-only text store in a file that has no name once opened. */
export class TextSpool {
  private readonly fd: number;
  private flushed = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  constructor(dir: string) {
    const tmp = mkdtempSync(join(dir, ".bodies-"));
    try {
      this.fd = openSync(join(tmp, "spool"), "wx+", 0o600);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  get bytes(): number {
    return this.flushed + this.pendingBytes;
  }

  /** Append `text` and return a reader for it. */
  append(text: string): () => string {
    if (text === "") return () => "";
    const buf = Buffer.from(text, "utf8");
    const at = this.bytes;
    const length = buf.length;
    this.pending.push(buf);
    this.pendingBytes += length;
    if (this.pendingBytes >= BUFFER_BYTES) this.flush();
    return () => this.read(at, length);
  }

  /** Append already UTF-8 encoded bytes and return a reader for them. */
  appendBytes(bytes: Uint8Array): () => string {
    const length = bytes.byteLength;
    if (length === 0) return () => "";
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, length);
    const at = this.bytes;
    this.pending.push(buf);
    this.pendingBytes += length;
    if (this.pendingBytes >= BUFFER_BYTES) this.flush();
    return () => this.read(at, length);
  }

  flush(): void {
    if (this.pendingBytes === 0) return;
    const all = Buffer.concat(this.pending, this.pendingBytes);
    // Nothing is dropped from `pending` until it is all on disk: after a failed write (ENOSPC) the next flush rewrites
    // the same range, and readers of already flushed text are unaffected.
    for (let done = 0; done < all.length;) done += writeSync(this.fd, all, done, all.length - done, this.flushed + done);
    this.flushed += all.length;
    this.pending = [];
    this.pendingBytes = 0;
  }

  private read(at: number, length: number): string {
    if (at + length > this.flushed) this.flush();
    const buf = Buffer.allocUnsafe(length);
    for (let done = 0; done < length;) {
      const n = readSync(this.fd, buf, done, length - done, at + done);
      if (n === 0) throw new Error(`record body spool ended at ${at + done}, expected ${at + length}`);
      done += n;
    }
    return buf.toString("utf8");
  }

  close(): void {
    closeSync(this.fd);
  }
}

interface LeanEntry {
  digest: string;
  rec?: RecordFile<unknown>;
  error?: Error;
  seen: number;
}

export class LeanRecordCache extends RecordCache {
  private readonly entries = new Map<string, LeanEntry>();
  private readonly spool: TextSpool;
  private generation = 0;

  /** @param dir Directory on a real disk (not tmpfs) for the body spool. */
  constructor(dir: string) {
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
    const entry: LeanEntry = { digest, seen: this.generation };
    let parsed: RecordFile<F>;
    try {
      parsed = parse();
    } catch (error) {
      entry.error = error as Error;
      this.entries.set(path, entry);
      this.stats.files = this.entries.size;
      throw error;
    }
    const body = this.spool.append(parsed.body);
    const rec: RecordFile<F> = Object.freeze({ path: parsed.path, data: deepFreeze(parsed.data), get body() { return body(); } });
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
    const entry: LeanEntry = { digest, seen: this.generation };
    let parsed: { data: F; body: Uint8Array };
    try {
      parsed = parse();
    } catch (error) {
      entry.error = error as Error;
      this.entries.set(path, entry);
      this.stats.files = this.entries.size;
      throw error;
    }
    const body = this.spool.appendBytes(parsed.body);
    const rec: RecordFile<F> = Object.freeze({ path, data: deepFreeze(parsed.data), get body() { return body(); } });
    entry.rec = rec as RecordFile<unknown>;
    this.entries.set(path, entry);
    this.stats.files = this.entries.size;
    return rec;
  }

  override clear(): void {
    super.clear();
    this.entries.clear();
  }

  /** Release the spool. Bodies of records from this cache can no longer be read. */
  close(): void {
    this.entries.clear();
    this.spool.close();
  }
}

/** True when `rec` came from a cache that shares frozen records, so its content can never change. */
export function isSharedRecord(rec: { data: unknown }): boolean {
  return Object.isFrozen(rec) && Object.isFrozen(rec.data);
}
