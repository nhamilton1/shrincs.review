// Minimal streaming tar.gz extractor for GitHub tarballs (no `tar` binary needed in the Lambda image).
// Safety (03 §2.3 B "tar-bomb isolation" applies to job VMs; this is the Lambda-side equivalent for content checks):
// - only regular files are written; symlinks, hard links, devices and FIFOs are skipped and listed in `special`;
// - the first path component (`<owner>-<repo>-<sha>/`) is stripped; absolute paths and `..` segments are refused;
// - limits on compressed bytes, kept bytes, decompressed stream bytes, entry count and per-file size (larger files are
//   skipped and listed).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface TarLimits {
  maxCompressedBytes: number;
  /** Bytes of the regular files actually kept (passing the path filter and `maxFileBytes`), written or sunk. */
  maxTotalBytes: number;
  /** Decompressed tar stream bytes, kept or not (decompression-bomb bound). Defaults to `STREAM_BYTES_FACTOR * maxTotalBytes`. */
  maxStreamBytes?: number;
  maxEntries: number;
  maxFileBytes: number;
}

// Filtered extractions read the whole archive but keep a slice of it. Charging skipped bytes to `maxTotalBytes` made
// mirror-sync fail with the full repository (2,149,611,520 bytes unpacked on 2026-12-24, growing ~170 MiB/day) while it
// kept a few MiB: 46 failed runs from 00:34Z to 13:34Z at the old 2 GiB cap. Skipped bytes cost only gunzip CPU, so
// they get a looser bound; the default 16 GiB still stops a decompression bomb.
export const STREAM_BYTES_FACTOR = 4;

// The content repository's own tarball must fit with room to grow. On 2026-12-15 it passed 400 MiB (410 MiB,
// 59,000 files), and by 2026-12-17 it passed 850 MiB (~133k tar entries), approaching the 1 GiB / 200k-entry cap.
// Lambdas that unpack it need the disk (or selective path filtering) for it: see ephemeral_storage in
// infra/modules/github-app-broker/main.tf.
// On 2026-12-24 a PR head's tarball passed 2 GiB (main at e402017: 2,149,611,520 bytes unpacked, 422 MiB compressed,
// ~312k entries), and from 00:10Z hygiene refused every PR with "archive larger than the decompressed limit": no gate
// ran, and the merge train merged nothing while 8,000 PRs waited. 4 GiB is the most the hygiene disk allows (it can
// spill two full trees to its 10 GiB /tmp); past that, Lambdas must stop unpacking the whole repository.
export const DEFAULT_TAR_LIMITS: TarLimits = {
  maxCompressedBytes: 1024 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  maxEntries: 800_000,
  maxFileBytes: 20 * 1024 * 1024,
};

/** Selects repository-relative paths to materialize (exact path set or predicate). */
export type TarPathFilter = ReadonlySet<string> | ((relPath: string) => boolean);

export class TarLimitError extends Error {
  override name = "TarLimitError";
}

export interface TarResult {
  files: number;
  bytes: number;
  skipped: string[];
  /** Paths of entries that are not regular files, directories or metadata (symlinks, hard links, devices, FIFOs). */
  special: string[];
  /** Paths of regular files whose tar mode carries any executable bit (`0o111`). */
  executable?: string[];
}

function octal(b: Buffer, start: number, len: number, strict = true): number {
  const f = b.subarray(start, start + len);
  if ((f[0]! & 0x80) !== 0) {
    // base-256 (GNU) for large non-negative sizes; reject negative two's-complement bit 0x40
    if ((f[0]! & 0x40) !== 0) {
      if (strict) throw new TarLimitError("negative base-256 tar header field");
      return Number.MAX_SAFE_INTEGER;
    }
    let n = f[0]! & 0x3f;
    for (let i = 1; i < f.length; i++) {
      n = n * 256 + f[i]!;
      if (!Number.isSafeInteger(n)) {
        if (strict) throw new TarLimitError("tar header size exceeds safe integer");
        return Number.MAX_SAFE_INTEGER;
      }
    }
    return n;
  }
  const s = f.toString("ascii").replace(/\0.*$/s, "").trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) {
    if (strict) throw new TarLimitError("malformed octal tar header field");
    return Number.MAX_SAFE_INTEGER;
  }
  const n = parseInt(s, 8);
  if (!Number.isSafeInteger(n) || n < 0) {
    if (strict) throw new TarLimitError("invalid tar header size");
    return Number.MAX_SAFE_INTEGER;
  }
  return n;
}

function cstr(b: Buffer, start: number, len: number): string {
  const f = b.subarray(start, start + len);
  const z = f.indexOf(0);
  return f.subarray(0, z < 0 ? f.length : z).toString("utf8");
}

function paxMeta(data: Buffer): { path?: string; size?: number } {
  let i = 0;
  let path: string | undefined;
  let size: number | undefined;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const lenStr = data.subarray(i, sp).toString("ascii");
    if (!/^\d+$/.test(lenStr)) break;
    const len = Number(lenStr);
    if (!Number.isSafeInteger(len) || len <= sp - i + 1 || i + len > data.length) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) {
      const k = rec.slice(0, eq);
      const v = rec.slice(eq + 1);
      if (k === "path") path = v;
      else if (k === "size") {
        if (!/^\d+$/.test(v)) throw new TarLimitError("malformed PAX size");
        const parsed = Number(v);
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TarLimitError("invalid PAX size");
        size = parsed;
      }
    }
    i += len;
  }
  return { path, size };
}

/** Repository-relative path after stripping the top directory, or undefined when unsafe/empty. */
export function safeRelative(name: string): string | undefined {
  const parts = name.split("/").filter((p) => p !== "" && p !== ".");
  parts.shift();
  if (parts.length === 0 || parts.some((p) => p === ".." || p.includes("\\") || p.includes("\0"))) return undefined;
  return parts.join("/");
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError");
}

/** Only contained regular files reach the optional sink, after the same archive and file limits. */
export const extractTarGzEffect = Effect.fn("tar.extractTarGz")(
  function* (
    src: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    dest: string,
    limits: TarLimits = DEFAULT_TAR_LIMITS,
    selected?: TarPathFilter,
    sink?: (abs: string, data: Buffer) => void,
  ): Effect.fn.Return<TarResult, unknown, Scope.Scope> {
    const pipeline = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const input =
          typeof (src as ReadableStream).getReader === "function"
            ? Readable.fromWeb(src as never)
            : Readable.from(src as AsyncIterable<Uint8Array> | Iterable<Uint8Array>);
        let compressed = 0;
        input.on("data", (c: Buffer) => {
          compressed += c.length;
          if (compressed > limits.maxCompressedBytes) {
            input.destroy(new TarLimitError("archive larger than the compressed limit"));
          }
        });
        const gunzip = input.pipe(createGunzip({ chunkSize: 128 * 1024 }));
        input.on("error", (e) => {
          if (!gunzip.destroyed) gunzip.destroy(e);
        });
        // A failed or abandoned gunzip unpipes, but the byte counter above keeps the source flowing: stop reading it.
        gunzip.on("close", () => {
          if (!input.destroyed) input.destroy();
        });
        const teardown = (err?: Error) => {
          input.unpipe(gunzip);
          if (!gunzip.destroyed) gunzip.destroy(err);
          if (!input.destroyed) input.destroy(err);
        };
        return { input, gunzip, teardown };
      }),
      ({ teardown }) => Effect.sync(() => teardown()),
    );

    const root = resolve(dest);
    const keep = typeof selected === "function" ? selected : selected ? (p: string) => selected.has(p) : undefined;
    const res: TarResult = { files: 0, bytes: 0, skipped: [], special: [], executable: [] };
    const maxStreamBytes = limits.maxStreamBytes ?? STREAM_BYTES_FACTOR * limits.maxTotalBytes;
    let total = 0;
    let entries = 0;
    let buf: Buffer = Buffer.alloc(0);
    let state:
      | { kind: "header" }
      | { kind: "data"; remaining: number; pad: number; type: string; path: string | undefined; chunks: Buffer[] | null; size: number } = {
      kind: "header",
    };
    let nextPath: string | undefined; // from a pax 'x' or GNU 'L' entry
    let nextSize: number | undefined; // from a pax 'x' entry
    let done = false;

    const finish = (s: Extract<typeof state, { kind: "data" }>) => {
      const data = s.chunks ? (s.chunks.length === 1 ? s.chunks[0]! : Buffer.concat(s.chunks)) : undefined;
      if (s.type === "x") {
        const meta = data ? paxMeta(data) : {};
        nextPath = meta.path;
        nextSize = meta.size;
        return;
      }
      if (s.type === "L") {
        nextPath = data ? cstr(data, 0, data.length) : undefined;
        return;
      }
      if (!s.path) return;
      if (!data) {
        res.skipped.push(s.path);
        return;
      }
      const abs = join(root, s.path);
      if (!abs.startsWith(root + sep)) return;
      if (res.bytes + data.length > limits.maxTotalBytes) throw new TarLimitError("archive larger than the decompressed limit");
      if (sink) sink(abs, data);
      else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, data);
      }
      res.files++;
      res.bytes += data.length;
    };

    const consumeChunk = (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxStreamBytes) throw new TarLimitError("archive stream larger than the decompressed stream limit");
      if (done) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (state.kind === "header") {
          if (buf.length < 512) break;
          const h = buf.subarray(0, 512);
          buf = buf.subarray(512);
          if (h.every((x) => x === 0)) {
            done = true;
            break;
          }
          if (++entries > limits.maxEntries) throw new TarLimitError("too many archive entries");
          const magic = cstr(h, 257, 6);
          const ustar = magic.startsWith("ustar");
          const type = String.fromCharCode(h[156]!) || "0";
          const mode = octal(h, 100, 8, ustar);
          const headerSize = octal(h, 124, 12, ustar);
          const meta = type === "x" || type === "L" || type === "g";
          const size = !meta && nextSize !== undefined ? nextSize : headerSize;
          const prefix = ustar ? cstr(h, 345, 155) : "";
          const rawName = nextPath ?? (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
          if (!meta) {
            nextPath = undefined;
            nextSize = undefined;
          }
          const regular = type === "0" || type === "\0" || type === "7";
          // Filter only the materialized files. Still parse metadata, record special/executable/unsafe entries,
          // and charge the entire archive to the entry and stream limits (only kept files count toward maxTotalBytes).
          const relPath = regular ? safeRelative(rawName) : undefined;
          if (regular && relPath === undefined) {
            res.special.push(rawName);
          }
          if (regular && relPath !== undefined && (mode & 0o111) !== 0) res.executable?.push(relPath);
          const path = relPath && keep && !keep(relPath) ? undefined : relPath;
          if (!meta && !regular && type !== "5") {
            const rel = safeRelative(rawName);
            res.special.push(rel ?? rawName);
          } else if (type === "5") {
            const dirParts = rawName.split("/").filter((p) => p !== "" && p !== ".");
            if (dirParts.some((p) => p === ".." || p.includes("\\") || p.includes("\0"))) {
              res.special.push(rawName);
            }
          }
          const collect = meta ? type !== "g" && size <= 1024 * 1024 : regular && path !== undefined && size <= limits.maxFileBytes;
          state = { kind: "data", remaining: size, pad: (512 - (size % 512)) % 512, type, path, chunks: collect ? [] : null, size };
          continue;
        }
        if (state.remaining > 0) {
          if (buf.length === 0) break;
          const take = Math.min(state.remaining, buf.length);
          state.chunks?.push(Buffer.from(buf.subarray(0, take)));
          buf = buf.subarray(take);
          state.remaining -= take;
          if (state.remaining > 0) break;
        }
        if (buf.length < state.pad) break;
        buf = buf.subarray(state.pad);
        finish(state);
        state = { kind: "header" };
      }
    };

    yield* Stream.fromAsyncIterable(pipeline.gunzip as AsyncIterable<Buffer>, (e) => e).pipe(
      Stream.runForEach((chunk) => Effect.try({ try: () => consumeChunk(chunk), catch: (e) => e })),
      Effect.onInterrupt(() =>
        Effect.sync(() => pipeline.teardown(new DOMException("The operation was aborted.", "AbortError"))),
      ),
    );
    return res;
  },
  Effect.scoped,
);

/** Promise adapter over `extractTarGzEffect`, preserving `AbortSignal` rejection semantics for non-Effect callers. */
export async function extractTarGz(
  src: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  dest: string,
  limits: TarLimits = DEFAULT_TAR_LIMITS,
  selected?: TarPathFilter,
  sink?: (abs: string, data: Buffer) => void,
  signal?: AbortSignal,
): Promise<TarResult> {
  if (signal?.aborted) {
    const err = abortError(signal);
    if (typeof (src as ReadableStream).cancel === "function") {
      void (src as ReadableStream).cancel(err).catch(() => {});
    }
    throw err;
  }
  return Effect.runPromise(extractTarGzEffect(src, dest, limits, selected, sink), { signal }).catch((error: unknown) => {
    if (signal?.aborted) throw abortError(signal);
    throw error;
  });
}
