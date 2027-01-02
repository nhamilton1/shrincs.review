import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize, sep } from "node:path";
import * as zlib from "node:zlib";
import type { RecordCheckout } from "../../../checker/src/loader.ts";

const EMPTY = Buffer.alloc(0);
const SPOOL_BLOCK_BYTES = 512 * 1024;
const SPOOL_READ_CACHE_BLOCKS = 4;
const SPOOL_MAX_CACHED_BLOCK_BYTES = 1024 * 1024;
const SPOOL_MODE_THRESHOLD_BYTES = 64 * 1024 * 1024;
const SPOOL_IO_BYTES = 1 << 30;
export const DEFAULT_ARCHIVE_ENTRY_LIMIT = 4_000_000;

const hasZstd = typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function";
const ZSTD_LEVEL_1: zlib.ZstdOptions | undefined = hasZstd
  ? { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } }
  : undefined;

function compressSpoolBlock(raw: Buffer): Buffer {
  const out: Uint8Array = hasZstd ? zlib.zstdCompressSync(raw, ZSTD_LEVEL_1) : zlib.deflateRawSync(raw, { level: 1 });
  return Buffer.isBuffer(out) ? out : Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * `rawLength` is the block's known decompressed size: as `chunkSize` it makes zlib produce the output in one piece
 * instead of many small chunks concatenated at the end (one allocation, no copy).
 */
function decompressSpoolBlock(compressed: Buffer, rawLength: number): Buffer {
  const opts = { chunkSize: Math.max(rawLength, 64) };
  const out: Uint8Array = hasZstd ? zlib.zstdDecompressSync(compressed, opts) : zlib.inflateRawSync(compressed, opts);
  return Buffer.isBuffer(out) ? out : Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

const unreachableArchiveSpools = new FinalizationRegistry<number>((fd) => {
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
});

/**
 * Block-compressed, unlinked single-file byte store for `ArchiveCheckout`.
 * Packs streamed file texts into 512 KiB blocks compressed with zstd level 1 (or raw deflate level 1 fallback) inside
 * an unlinked `/tmp` file descriptor, keeping multi-gigabyte validation trees out of V8 heap and eliminating 400k+
 * loose-file spills onto `/tmp`.
 */
export class ArchiveByteSpool {
  private readonly fd: number;
  private diskBytes = 0;
  private rawTotalBytes = 0;
  private readonly blockOffsets: number[] = [];
  private readonly blockLengths: number[] = [];
  private readonly blockRawLengths: number[] = [];
  private pendingBuf: Buffer | null = null;
  private pendingLen = 0;
  private readCache: { block: number; raw: Buffer }[] = [];
  /** The slice read last and its bytes: repeated reads of one file return the same Buffer, and at most one block is kept by it. */
  private lastSlice: SpoolSlice | undefined;
  private lastBytes: Buffer | undefined;
  private readonly readStats = { memoHits: 0, hits: 0, misses: 0, decodedBytes: 0, decodeMs: 0, peakArrayBuffers: 0 };
  private readonly blocksRead = new Set<number>();
  private refs = 1;
  private closed = false;

  constructor(dir = tmpdir()) {
    const tmp = mkdtempSync(join(dir, ".archive-spool-"));
    try {
      this.fd = openSync(join(tmp, "spool"), "wx+", 0o600);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    unreachableArchiveSpools.register(this, this.fd, this);
  }

  get compressedBytes(): number {
    return this.diskBytes;
  }

  get rawBytes(): number {
    return this.rawTotalBytes;
  }

  /** Read counters since this spool was created: blocks decoded, re-decoded and from the cache (hygiene logs them). */
  get stats(): SpoolReadStats {
    const r = this.readStats;
    return {
      memo_hits: r.memoHits,
      hits: r.hits,
      misses: r.misses,
      blocks: this.blockOffsets.length,
      blocks_read: this.blocksRead.size,
      redecodes: r.misses - this.blocksRead.size,
      decoded_mb: Math.round(r.decodedBytes / 2 ** 20),
      decode_ms: Math.round(r.decodeMs),
      peak_array_buffers_mb: Math.round(r.peakArrayBuffers / 2 ** 20),
    };
  }

  /**
   * The bytes of `slice` (from this spool). Deliberately no WeakRef memo: a WeakRef made during a synchronous job keeps
   * its target, a view of a whole 512 KiB block, alive until that job ends, and the base build is one job of minutes,
   * so every block it decoded stayed in memory until the build finished (2027-01-02).
   */
  readStored(slice: SpoolSlice): Buffer {
    if (slice === this.lastSlice && this.lastBytes) {
      this.readStats.memoHits++;
      return this.lastBytes;
    }
    const bytes = this.readSlice(slice.block, slice.offset, slice.length);
    this.lastSlice = slice;
    this.lastBytes = bytes;
    return bytes;
  }

  retain(): void {
    if (this.closed) throw new Error("archive byte spool: closed");
    this.refs++;
  }

  release(): void {
    if (this.closed) return;
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs === 0) this.forceClose();
  }

  private forceClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingBuf = null;
    this.pendingLen = 0;
    this.readCache = [];
    this.lastSlice = undefined;
    this.lastBytes = undefined;
    unreachableArchiveSpools.unregister(this);
    closeSync(this.fd);
  }

  private writeCompressedBlock(raw: Buffer): number {
    const compressed = compressSpoolBlock(raw);
    const start = this.diskBytes;
    for (let done = 0; done < compressed.length; ) {
      done += writeSync(
        this.fd,
        compressed,
        done,
        Math.min(SPOOL_IO_BYTES, compressed.length - done),
        start + done,
      );
    }
    const index = this.blockOffsets.length;
    this.blockOffsets.push(start);
    this.blockLengths.push(compressed.length);
    this.blockRawLengths.push(raw.length);
    this.diskBytes += compressed.length;
    return index;
  }

  flush(): void {
    if (this.pendingLen > 0 && this.pendingBuf) {
      this.writeCompressedBlock(this.pendingBuf.subarray(0, this.pendingLen));
    }
    this.pendingBuf = null;
    this.pendingLen = 0;
  }

  append(data: Buffer): SpoolSlice {
    if (this.closed) throw new Error("archive byte spool: closed");
    const length = data.length;
    this.rawTotalBytes += length;
    if (this.pendingLen > 0 && this.pendingLen + length > SPOOL_BLOCK_BYTES) {
      this.flush();
    }
    if (length >= SPOOL_BLOCK_BYTES) {
      const block = this.writeCompressedBlock(data);
      return { spool: this, block, offset: 0, length };
    }
    if (!this.pendingBuf) {
      this.pendingBuf = Buffer.allocUnsafe(SPOOL_BLOCK_BYTES);
    }
    const offset = this.pendingLen;
    const block = this.blockOffsets.length;
    data.copy(this.pendingBuf, offset);
    this.pendingLen += length;
    if (this.pendingLen === SPOOL_BLOCK_BYTES) {
      this.flush();
    }
    return { spool: this, block, offset, length };
  }

  readSlice(block: number, offset: number, length: number): Buffer {
    if (length === 0) return EMPTY;
    if (this.closed) throw new Error("archive byte spool: closed");
    if (block === this.blockOffsets.length) {
      if (!this.pendingBuf || offset + length > this.pendingLen) {
        throw new Error(`archive byte spool: invalid pending slice (${offset}+${length})`);
      }
      return Buffer.from(this.pendingBuf.subarray(offset, offset + length));
    }
    for (let i = 0; i < this.readCache.length; i++) {
      const hit = this.readCache[i]!;
      if (hit.block === block) {
        if (i > 0) {
          this.readCache.splice(i, 1);
          this.readCache.unshift(hit);
        }
        this.readStats.hits++;
        return hit.raw.subarray(offset, offset + length);
      }
    }
    const diskPos = this.blockOffsets[block];
    const compLen = this.blockLengths[block];
    const expectedRawLen = this.blockRawLengths[block];
    if (diskPos === undefined || compLen === undefined || expectedRawLen === undefined) {
      throw new Error(`archive byte spool: unknown block ${block}`);
    }
    const compBuf = Buffer.allocUnsafe(compLen);
    for (let done = 0; done < compLen; ) {
      const n = readSync(this.fd, compBuf, done, Math.min(SPOOL_IO_BYTES, compLen - done), diskPos + done);
      if (n === 0) throw new Error(`archive byte spool ended at ${diskPos + done}, expected ${diskPos + compLen}`);
      done += n;
    }
    const t0 = performance.now();
    const raw = decompressSpoolBlock(compBuf, expectedRawLen);
    const r = this.readStats;
    r.decodeMs += performance.now() - t0;
    r.misses++;
    r.decodedBytes += raw.length;
    this.blocksRead.add(block);
    if ((r.misses & 63) === 1) r.peakArrayBuffers = Math.max(r.peakArrayBuffers, process.memoryUsage().arrayBuffers);
    if (raw.length !== expectedRawLen) {
      throw new Error(`archive byte spool: block ${block} decoded ${raw.length} bytes, expected ${expectedRawLen}`);
    }
    if (raw.length <= SPOOL_MAX_CACHED_BLOCK_BYTES) {
      this.readCache.unshift({ block, raw });
      if (this.readCache.length > SPOOL_READ_CACHE_BLOCKS) this.readCache.pop();
    }
    return raw.subarray(offset, offset + length);
  }
}

interface SpoolSlice {
  readonly spool: ArchiveByteSpool;
  readonly block: number;
  readonly offset: number;
  readonly length: number;
}

/** `ArchiveByteSpool.stats`: numbers only, for `hygiene.base-reload-prepared`. */
export interface SpoolReadStats {
  memo_hits: number;
  hits: number;
  misses: number;
  blocks: number;
  blocks_read: number;
  redecodes: number;
  decoded_mb: number;
  decode_ms: number;
  peak_array_buffers_mb: number;
}

type StoredFile = Buffer | SpoolSlice;

function isSpoolSlice(v: StoredFile): v is SpoolSlice {
  return !Buffer.isBuffer(v);
}

function readStoredBytes(v: StoredFile): Buffer {
  return isSpoolSlice(v) ? v.spool.readStored(v) : v;
}

/** Paths `loadRepo` actually reads; evidence and platform files only need their paths for `walk`/`exists` (witness.json is read too). */
export function needsBytes(path: string): boolean {
  const norm = path.replaceAll("\\", "/");
  if (norm.includes("/evidence/")) return norm.endsWith("/evidence/witness.json");
  return norm.endsWith(".md") || norm.endsWith(".yaml") || norm.endsWith("/baseline/CURRENT");
}

/** One complete validation archive. Streams file texts into an unlinked block-compressed spool when `byteLimit >= 64 MiB` (or `spoolDir` is set); small test budgets still exercise disk spill. */
export class ArchiveCheckout implements RecordCheckout {
  private files = new Map<string, StoredFile>();
  private dirs = new Map<string, Set<string>>();
  /** In-memory V8 heap bytes held directly as `Buffer`s (excludes spooled bytes). */
  private bytes = 0;
  private spilled = false;
  private sealed = false;
  private closed = false;
  private ownSpool: ArchiveByteSpool | undefined;
  private readonly retainedSpools = new Set<ArchiveByteSpool>();
  private readonly resolvedSpoolDir: string | undefined;

  constructor(
    public readonly root: string,
    private readonly byteLimit = 512 * 1024 * 1024,
    private readonly entryLimit = DEFAULT_ARCHIVE_ENTRY_LIMIT,
    spoolDir?: string | null,
  ) {
    if (spoolDir === null) {
      this.resolvedSpoolDir = undefined;
    } else if (typeof spoolDir === "string") {
      this.resolvedSpoolDir = spoolDir;
    } else if (this.byteLimit >= SPOOL_MODE_THRESHOLD_BYTES) {
      this.resolvedSpoolDir = tmpdir();
    }
  }

  get source(): RecordCheckout | undefined {
    return this.spilled ? undefined : this;
  }

  /** Read counters of this checkout's own spool (undefined when unspooled). */
  get spoolStats(): SpoolReadStats | undefined {
    return this.ownSpool?.stats;
  }

  /** Compressed bytes currently written to this checkout's own spool file (0 when empty or unspooled). */
  get spooledCompressedBytes(): number {
    return this.ownSpool?.compressedBytes ?? 0;
  }

  /** Freeze this snapshot, flushing any open spool block so buffers/spools can be shared by `forkWithDelta`. */
  seal(): void {
    this.ownSpool?.flush();
    this.sealed = true;
  }

  /** Release retained spool file descriptors once this checkout is no longer used. Safe to call repeatedly. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ownSpool?.flush();
    this.ownSpool = undefined;
    for (const s of this.retainedSpools) s.release();
    this.retainedSpools.clear();
  }

  /** Empty again, as if new: for a load that failed part way and starts over from another source. */
  reset(): void {
    if (this.sealed) throw new Error("archive checkout: sealed");
    this.files.clear();
    this.dirs.clear();
    this.bytes = 0;
    this.ownSpool = undefined;
    for (const s of this.retainedSpools) s.release();
    this.retainedSpools.clear();
    if (this.spilled) rmSync(this.root, { recursive: true, force: true });
    this.spilled = false;
  }

  private ensureOwnSpool(): ArchiveByteSpool | undefined {
    if (!this.resolvedSpoolDir) return undefined;
    if (!this.ownSpool) {
      this.ownSpool = new ArchiveByteSpool(this.resolvedSpoolDir);
      this.retainedSpools.add(this.ownSpool);
    }
    return this.ownSpool;
  }

  private writeDisk(path: string, data: Buffer) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }

  /** Called by the tar reader with normalized, contained absolute paths only. */
  add(path: string, data: Buffer): void {
    if (this.sealed) throw new Error("archive checkout: sealed");
    // Spool-backed callers allow more decompressed bytes than fit on /tmp. A contributor-controlled long path or
    // entry count must not turn that compressed store into an unbounded loose-file extraction of the whole tree.
    if (this.resolvedSpoolDir && (this.files.size + this.dirs.size >= this.entryLimit || path.length > 512)) {
      throw new Error("archive checkout: spool metadata limit exceeded");
    }
    const keep = needsBytes(path);
    const raw = keep && data.length > 0 ? data : EMPTY;
    const spool = raw.length > 0 && !this.spilled ? this.ensureOwnSpool() : undefined;
    const heapCost = spool ? 0 : raw.length;
    this.bytes += heapCost;
    if (!this.spilled && (this.bytes > this.byteLimit || this.files.size + this.dirs.size >= this.entryLimit || path.length > 512)) {
      for (const [p, stored] of this.files) this.writeDisk(p, readStoredBytes(stored));
      this.files.clear();
      this.dirs.clear();
      this.ownSpool = undefined;
      for (const s of this.retainedSpools) s.release();
      this.retainedSpools.clear();
      this.spilled = true;
    }
    if (this.spilled) return this.writeDisk(path, raw);
    if (this.dirs.has(path)) throw new Error("archive checkout: file replaces directory");
    const stored: StoredFile = spool ? spool.append(raw) : raw;
    this.files.set(path, stored);
    for (let child = path; child !== this.root; ) {
      const parent = dirname(child);
      if (parent === child || this.files.has(parent)) throw new Error("archive checkout: invalid parent");
      const siblings = this.dirs.get(parent);
      if (siblings) {
        siblings.add(basename(child));
        break;
      }
      this.dirs.set(parent, new Set([basename(child)]));
      child = parent;
    }
  }

  /**
   * Seal this checkout and return a new sealed snapshot with `addedOrModified` files and `deleted` paths applied.
   * Unchanged buffers/spool slices and untouched directory sets are shared with this checkout; a mutated directory set
   * is cloned once (copy-on-write). Keys are normalized absolute paths under `this.root`. Returns undefined (never
   * spills) when this checkout already spilled, a path is invalid, a file/directory replacement conflicts, or a limit
   * would be exceeded, so the caller can fall back to a full tarball load.
   */
  forkWithDelta(
    addedOrModified: ReadonlyMap<string, Buffer>,
    deleted: ReadonlySet<string>,
  ): ArchiveCheckout | undefined {
    if (this.spilled || this.closed) return undefined;
    this.seal();
    const validPath = (raw: string): raw is string =>
      typeof raw === "string"
      && raw.length > this.root.length + 1
      && raw.length <= 512
      && !raw.endsWith("/")
      && !raw.endsWith(sep)
      && raw === normalize(raw)
      && raw.startsWith(this.root + sep);
    for (const raw of deleted) if (!validPath(raw)) return undefined;
    for (const raw of addedOrModified.keys()) if (!validPath(raw)) return undefined;

    const candidate = new ArchiveCheckout(
      this.root,
      this.byteLimit,
      this.entryLimit,
      this.resolvedSpoolDir ?? null,
    );
    candidate.files = new Map(this.files);
    candidate.dirs = new Map(this.dirs);
    candidate.bytes = this.bytes;
    const clonedDirs = new Set<string>();
    const ownedDir = (parent: string): Set<string> => {
      const existing = candidate.dirs.get(parent);
      if (!existing) {
        const created = new Set<string>();
        candidate.dirs.set(parent, created);
        clonedDirs.add(parent);
        return created;
      }
      if (clonedDirs.has(parent)) return existing;
      const copy = new Set(existing);
      candidate.dirs.set(parent, copy);
      clonedDirs.add(parent);
      return copy;
    };

    for (const delPath of deleted) {
      if (candidate.dirs.has(delPath)) return undefined;
      const old = candidate.files.get(delPath);
      if (!old) continue;
      if (Buffer.isBuffer(old)) candidate.bytes -= old.length;
      candidate.files.delete(delPath);
      for (let child = delPath; child !== this.root; ) {
        const parent = dirname(child);
        if (parent === child) return undefined;
        const siblings = ownedDir(parent);
        siblings.delete(basename(child));
        if (siblings.size === 0) {
          candidate.dirs.delete(parent);
          child = parent;
        } else break;
      }
    }

    for (const [addPath, rawBytes] of addedOrModified) {
      if (candidate.dirs.has(addPath)) return undefined;
      for (let ancestor = dirname(addPath); ancestor !== this.root; ) {
        if (candidate.files.has(ancestor)) return undefined;
        const parent = dirname(ancestor);
        if (parent === ancestor) return undefined;
        ancestor = parent;
      }
      const raw = needsBytes(addPath) && rawBytes.length > 0 ? rawBytes : EMPTY;
      const previous = candidate.files.get(addPath);
      if (previous && Buffer.isBuffer(previous)) candidate.bytes -= previous.length;
      candidate.bytes += raw.length;
      candidate.files.set(addPath, raw);
      for (let child = addPath; child !== this.root; ) {
        const parent = dirname(child);
        if (parent === child) return undefined;
        ownedDir(parent).add(basename(child));
        child = parent;
      }
    }

    // If repeated COW advances accumulated > 32 MiB of inline delta buffers in spooled mode, pack them into a delta spool.
    if (candidate.resolvedSpoolDir && candidate.bytes > 32 * 1024 * 1024) {
      const deltaSpool = candidate.ensureOwnSpool()!;
      for (const [p, v] of candidate.files) {
        if (Buffer.isBuffer(v) && v.length > 0) {
          candidate.files.set(p, deltaSpool.append(v));
        }
      }
      candidate.bytes = 0;
    }

    if (candidate.bytes > this.byteLimit || candidate.files.size + candidate.dirs.size > this.entryLimit) {
      candidate.close();
      return undefined;
    }
    for (const s of this.retainedSpools) {
      s.retain();
      candidate.retainedSpools.add(s);
    }
    candidate.seal();
    return candidate;
  }

  exists(path: string): boolean {
    return this.files.has(path) || this.dirs.has(path);
  }

  /** Whether `path` is a directory in this checkout (false for files and missing paths). */
  isDirectory(path: string): boolean {
    return this.dirs.has(path);
  }

  read(path: string): string {
    const data = this.files.get(path);
    if (!data) throw new Error(`archive checkout: expected file at ${path}`);
    return readStoredBytes(data).toString("utf8");
  }

  /** Shared read-only view of the stored bytes (zero-copy across COW forks; callers must not mutate). */
  readBytes(path: string): Buffer {
    const data = this.files.get(path);
    if (!data) throw new Error(`archive checkout: expected file at ${path}`);
    return readStoredBytes(data);
  }

  list(dir: string): string[] {
    if (this.files.has(dir)) throw new Error(`archive checkout: expected directory at ${dir}`);
    return [...(this.dirs.get(dir) ?? [])];
  }

  walk(dir: string, pred: (path: string) => boolean, out: string[] = []): string[] {
    for (const name of this.list(dir).sort()) {
      const path = join(dir, name);
      if (this.dirs.has(path)) this.walk(path, pred, out);
      else if (pred(path)) out.push(path);
    }
    return out;
  }
}

/**
 * Read-only view of an `ArchiveCheckout` with a small set of added/modified files and deletions applied on top.
 * Keys are normalized absolute paths under `base.root`; the base checkout is never mutated and unchanged files are
 * read directly from it, so constructing and walking the overlay costs O(changed), not O(base files).
 */
export class OverlayArchiveCheckout implements RecordCheckout {
  readonly root: string;
  private readonly added = new Map<string, Buffer>();
  private readonly deleted = new Set<string>();
  /** Directories that gain at least one added/modified child (file or subdirectory). */
  private readonly addedDirs = new Map<string, Set<string>>();
  /** All directories whose listing can differ from `base` because of an addition or deletion below them. */
  private readonly modifiedDirs = new Set<string>();

  constructor(
    private readonly base: ArchiveCheckout,
    addedOrModified: ReadonlyMap<string, Buffer>,
    deleted: ReadonlySet<string>,
  ) {
    this.root = base.root;
    const inside = (path: string) => path === this.root || path.startsWith(this.root + sep);
    for (const raw of deleted) {
      const path = normalize(raw);
      if (inside(path)) this.deleted.add(path);
    }
    for (const [raw, bytes] of addedOrModified) {
      const path = normalize(raw);
      if (!inside(path) || this.deleted.has(path)) continue;
      this.added.set(path, bytes);
    }
    const noteAncestors = (path: string, addedChild: boolean) => {
      for (let child = path; child !== this.root; ) {
        const parent = dirname(child);
        if (parent === child || !inside(parent)) break;
        this.modifiedDirs.add(parent);
        if (addedChild) {
          let children = this.addedDirs.get(parent);
          if (!children) this.addedDirs.set(parent, (children = new Set()));
          children.add(basename(child));
        }
        child = parent;
      }
    };
    for (const path of this.added.keys()) noteAncestors(path, true);
    for (const path of this.deleted) noteAncestors(path, false);
  }

  /** True when `p` or an ancestor in `base` was removed or replaced by an added file. */
  private isBaseHidden(p: string): boolean {
    if (this.deleted.has(p)) return true;
    for (let cur = p; cur !== this.root; ) {
      const parent = dirname(cur);
      if (parent === cur) break;
      if (this.deleted.has(parent) || this.added.has(parent)) return true;
      cur = parent;
    }
    return false;
  }

  /** True when `dir` still has at least one surviving file or subdirectory after overlay operations. */
  private hasContent(dir: string): boolean {
    if (this.added.has(dir)) return false;
    if (this.addedDirs.get(dir)?.size) return true;
    if (this.isBaseHidden(dir)) return false;
    if (!this.base.isDirectory(dir)) return false;
    for (const name of this.base.list(dir)) {
      const child = join(dir, name);
      if (this.added.has(child) || this.addedDirs.has(child)) return true;
      if (this.deleted.has(child)) continue;
      if (this.base.isDirectory(child)) {
        if (this.hasContent(child)) return true;
      } else if (this.base.exists(child)) {
        return true;
      }
    }
    return false;
  }

  private isDirectory(path: string): boolean {
    const p = normalize(path);
    if (this.added.has(p)) return false;
    if (this.addedDirs.has(p)) return true;
    if (this.isBaseHidden(p)) return false;
    if (!this.modifiedDirs.has(p)) return this.base.isDirectory(p);
    return this.base.isDirectory(p) && this.hasContent(p);
  }

  exists(path: string): boolean {
    const p = normalize(path);
    if (this.added.has(p) || this.addedDirs.has(p)) return true;
    if (this.isBaseHidden(p)) return false;
    if (this.base.isDirectory(p)) return this.hasContent(p);
    return this.base.exists(p);
  }

  read(path: string): string {
    const p = normalize(path);
    const added = this.added.get(p);
    if (added) return added.toString("utf8");
    if (this.addedDirs.has(p) || this.isBaseHidden(p)) throw new Error(`archive checkout: expected file at ${p}`);
    return this.base.read(p);
  }

  readBytes(path: string): Buffer {
    const p = normalize(path);
    const added = this.added.get(p);
    if (added) return added;
    if (this.addedDirs.has(p) || this.isBaseHidden(p)) throw new Error(`archive checkout: expected file at ${p}`);
    return this.base.readBytes(p);
  }

  list(dir: string): string[] {
    const d = normalize(dir);
    if (this.added.has(d)) throw new Error(`archive checkout: expected directory at ${d}`);
    const addedDir = this.addedDirs.has(d);
    const baseVisible = !this.isBaseHidden(d);
    const baseDir = baseVisible && this.base.isDirectory(d);
    if (!baseDir && !addedDir) {
      if (baseVisible && this.base.exists(d)) throw new Error(`archive checkout: expected directory at ${d}`);
      return [];
    }
    const names = new Set<string>();
    if (baseDir) {
      for (const name of this.base.list(d)) {
        const child = join(d, name);
        if (this.added.has(child) || this.addedDirs.has(child)) {
          names.add(name);
        } else if (this.deleted.has(child)) {
          continue;
        } else if (this.base.isDirectory(child)) {
          if (this.hasContent(child)) names.add(name);
        } else if (this.base.exists(child)) {
          names.add(name);
        }
      }
    }
    const addedChildren = this.addedDirs.get(d);
    if (addedChildren) {
      for (const name of addedChildren) {
        names.add(name);
      }
    }
    return [...names];
  }

  walk(dir: string, pred: (path: string) => boolean, out: string[] = []): string[] {
    const d = normalize(dir);
    for (const name of this.list(d).sort()) {
      const path = join(d, name);
      if (this.isDirectory(path)) this.walk(path, pred, out);
      else if (pred(path)) out.push(path);
    }
    return out;
  }
}
