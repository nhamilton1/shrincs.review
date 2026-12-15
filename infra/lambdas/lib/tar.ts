// Minimal streaming tar.gz extractor for GitHub tarballs (no `tar` binary needed in the Lambda image).
// Safety (03 §2.3 B "tar-bomb isolation" applies to job VMs; this is the Lambda-side equivalent for content checks):
// - only regular files are written; symlinks, hard links, devices and FIFOs are skipped and listed in `special`;
// - the first path component (`<owner>-<repo>-<sha>/`) is stripped; absolute paths and `..` segments are refused;
// - limits on compressed bytes, decompressed bytes, entry count and per-file size (larger files are skipped and listed).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface TarLimits {
  maxCompressedBytes: number;
  maxTotalBytes: number;
  maxEntries: number;
  maxFileBytes: number;
}

export const DEFAULT_TAR_LIMITS: TarLimits = {
  maxCompressedBytes: 200 * 1024 * 1024,
  maxTotalBytes: 400 * 1024 * 1024,
  maxEntries: 200_000,
  maxFileBytes: 20 * 1024 * 1024,
};

export class TarLimitError extends Error {
  override name = "TarLimitError";
}

export interface TarResult {
  files: number;
  bytes: number;
  skipped: string[];
  /** Paths of entries that are not regular files, directories or metadata (symlinks, hard links, devices, FIFOs). */
  special: string[];
}

function octal(b: Buffer, start: number, len: number): number {
  const f = b.subarray(start, start + len);
  if ((f[0]! & 0x80) !== 0) {
    // base-256 (GNU) for large sizes
    let n = 0;
    for (let i = 1; i < f.length; i++) n = n * 256 + f[i]!;
    return n;
  }
  const s = f.toString("ascii").replace(/\0.*$/s, "").trim();
  return s ? parseInt(s, 8) : 0;
}

function cstr(b: Buffer, start: number, len: number): string {
  const f = b.subarray(start, start + len);
  const z = f.indexOf(0);
  return f.subarray(0, z < 0 ? f.length : z).toString("utf8");
}

function paxPath(data: Buffer): string | undefined {
  let i = 0;
  let path: string | undefined;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = Number(data.subarray(i, sp).toString("ascii"));
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0 && rec.slice(0, eq) === "path") path = rec.slice(eq + 1);
    i += len;
  }
  return path;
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
    selected?: ReadonlySet<string>,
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

    const root = normalize(dest);
    const res: TarResult = { files: 0, bytes: 0, skipped: [], special: [] };
    let total = 0;
    let entries = 0;
    let buf: Buffer = Buffer.alloc(0);
    let state:
      | { kind: "header" }
      | { kind: "data"; remaining: number; pad: number; type: string; path: string | undefined; chunks: Buffer[] | null; size: number } = {
      kind: "header",
    };
    let nextPath: string | undefined; // from a pax 'x' or GNU 'L' entry
    let done = false;

    const finish = (s: Extract<typeof state, { kind: "data" }>) => {
      const data = s.chunks ? (s.chunks.length === 1 ? s.chunks[0]! : Buffer.concat(s.chunks)) : undefined;
      if (s.type === "x") {
        nextPath = data ? paxPath(data) : undefined;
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
      if (total > limits.maxTotalBytes) throw new TarLimitError("archive larger than the decompressed limit");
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
          const type = String.fromCharCode(h[156]!) || "0";
          const size = octal(h, 124, 12);
          const magic = cstr(h, 257, 6);
          const prefix = magic.startsWith("ustar") ? cstr(h, 345, 155) : "";
          const rawName = nextPath ?? (prefix ? `${prefix}/${cstr(h, 0, 100)}` : cstr(h, 0, 100));
          const meta = type === "x" || type === "L" || type === "g";
          if (!meta) nextPath = undefined;
          const regular = type === "0" || type === "\0" || type === "7";
          // Filter only the materialized files. Still parse metadata and charge the entire archive to all limits.
          const relPath = regular ? safeRelative(rawName) : undefined;
          const path = relPath && selected && !selected.has(relPath) ? undefined : relPath;
          if (!meta && !regular && type !== "5") {
            const rel = safeRelative(rawName);
            if (rel !== undefined) res.special.push(rel);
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
  selected?: ReadonlySet<string>,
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
