// Streamed gzipped NDJSON deploy manifest (`site/_deploy/state.ndjson.gz`) for `site-deployer`.
// Replaces monolithic `JSON.stringify(state)` (which hits V8's 512 MiB string limit on large sites) with a
// line-oriented NDJSON stream piped directly through zlib gzip/gunzip into a `Map<string, string>`:
//   Line 1:      {"schema":2,"sha":"...","digest":"...","run_id":123,"updated_at":"...","deployed_at":"...","signed_at":"...","file_count":N}\n
//   Lines 2..N+1: ["rel/path","sha256hex"]\n
// Keeps peak memory bounded and shrinks S3 state storage by ~10-15x while supporting 1,000,000+ entries.
import { once } from "node:events";
import { Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";

export const STATE_SCHEMA_VERSION = 2;
export const STATE_KEY_NAME = "state.ndjson.gz";
export const LEGACY_STATE_KEY_NAME = "state.json";
export const STATE_CONTENT_TYPE = "application/x-ndjson";
export const STATE_CONTENT_ENCODING = "gzip";

/** Flush buffered NDJSON text into zlib every ~64 KiB so no giant JS string is ever allocated. */
const ENCODE_FLUSH_CHARS = 64 * 1024;
/** Maximum characters permitted in a single NDJSON file entry line (guards against malformed newline-free streams). */
const MAX_STATE_LINE_CHARS = 16 * 1024;
/** Maximum characters permitted in the NDJSON header line (accommodates optional retired_assets map). */
const MAX_STATE_HEADER_CHARS = 64 * 1024;
/** Upper bound on entries accepted while decoding a state manifest. */
const MAX_STATE_FILES = 2_000_000;

const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export interface DeployStateHeader {
  schema: typeof STATE_SCHEMA_VERSION;
  sha: string;
  digest: string;
  run_id: number;
  updated_at: string;
  deployed_at?: string;
  signed_at?: string;
  file_count: number;
  /** Retired hashed CSS/font assets retained in S3 for 7d: site-relative path -> retired_at ISO timestamp (ADR 0050). */
  retired_assets?: Record<string, string>;
}

export interface DeployState {
  sha: string;
  run_id: number;
  digest: string;
  deployed_at: string;
  /** Signing time of the deployed attestation (absent in states written before it was recorded). */
  signed_at?: string;
  /** Site-relative path -> sha256 hex of what was uploaded. */
  files: ReadonlyMap<string, string>;
  /** Retired hashed CSS/font assets awaiting 7d S3 deletion grace period: site-relative path -> retired_at ISO timestamp. */
  retired_assets?: ReadonlyMap<string, string>;
}

/** Thrown when `state.ndjson.gz` is corrupt, truncated, or structurally invalid. */
export class StateFormatError extends Error {
  constructor(message: string) {
    super(`state: ${message}`);
    this.name = "StateFormatError";
  }
}

function* sliceBytes(buf: Uint8Array, chunkSize = 256 * 1024): Generator<Uint8Array> {
  for (let off = 0; off < buf.byteLength; off += chunkSize) {
    yield buf.subarray(off, Math.min(off + chunkSize, buf.byteLength));
  }
}

function parseHeader(line: string): DeployStateHeader {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new StateFormatError("state.ndjson.gz header is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new StateFormatError("state.ndjson.gz header must be a JSON object");
  }
  const h = raw as Record<string, unknown>;
  if (h.schema !== STATE_SCHEMA_VERSION) {
    throw new StateFormatError(`state.ndjson.gz unsupported schema ${JSON.stringify(h.schema)}`);
  }
  if (typeof h.sha !== "string" || !SHA40_RE.test(h.sha)) {
    throw new StateFormatError("state.ndjson.gz header sha must be a 40-hex commit");
  }
  if (typeof h.digest !== "string" || !SHA256_RE.test(h.digest)) {
    throw new StateFormatError("state.ndjson.gz header digest must be a 64-hex sha256");
  }
  if (typeof h.run_id !== "number" || !Number.isSafeInteger(h.run_id) || h.run_id <= 0) {
    throw new StateFormatError("state.ndjson.gz header run_id must be a positive integer");
  }
  const updatedAt = typeof h.updated_at === "string" && h.updated_at.length > 0 ? h.updated_at : undefined;
  const deployedAt = typeof h.deployed_at === "string" && h.deployed_at.length > 0 ? h.deployed_at : undefined;
  const ts = deployedAt ?? updatedAt;
  if (!ts) {
    throw new StateFormatError("state.ndjson.gz header must include updated_at or deployed_at");
  }
  if (h.signed_at !== undefined && (typeof h.signed_at !== "string" || h.signed_at.length === 0)) {
    throw new StateFormatError("state.ndjson.gz header signed_at must be a non-empty string when present");
  }
  if (typeof h.file_count !== "number" || !Number.isSafeInteger(h.file_count) || h.file_count < 0 || h.file_count > MAX_STATE_FILES) {
    throw new StateFormatError(`state.ndjson.gz header file_count out of range: ${JSON.stringify(h.file_count)}`);
  }
  let retiredAssets: Record<string, string> | undefined;
  if (h.retired_assets !== undefined) {
    if (typeof h.retired_assets !== "object" || h.retired_assets === null || Array.isArray(h.retired_assets)) {
      throw new StateFormatError("state.ndjson.gz header retired_assets must be an object when present");
    }
    retiredAssets = {};
    for (const [k, v] of Object.entries(h.retired_assets as Record<string, unknown>)) {
      if (k.length === 0 || typeof v !== "string" || v.length === 0) {
        throw new StateFormatError("state.ndjson.gz header retired_assets has invalid entry");
      }
      retiredAssets[k] = v;
    }
  }
  return {
    schema: STATE_SCHEMA_VERSION,
    sha: h.sha,
    digest: h.digest,
    run_id: h.run_id,
    updated_at: updatedAt ?? ts,
    deployed_at: ts,
    ...(h.signed_at !== undefined ? { signed_at: h.signed_at } : {}),
    file_count: h.file_count,
    ...(retiredAssets && Object.keys(retiredAssets).length > 0 ? { retired_assets: retiredAssets } : {}),
  };
}

function parseEntry(line: string, lineNum: number): [string, string] {
  if (line.length === 0) {
    throw new StateFormatError(`state.ndjson.gz line ${lineNum} is empty`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new StateFormatError(`state.ndjson.gz line ${lineNum} is not valid JSON`);
  }
  if (!Array.isArray(raw) || raw.length !== 2) {
    throw new StateFormatError(`state.ndjson.gz line ${lineNum} must be a [path, sha256] pair`);
  }
  const [path, hash] = raw as [unknown, unknown];
  if (typeof path !== "string" || path.length === 0) {
    throw new StateFormatError(`state.ndjson.gz line ${lineNum} has invalid path`);
  }
  if (typeof hash !== "string" || !SHA256_RE.test(hash)) {
    throw new StateFormatError(`state.ndjson.gz line ${lineNum} has invalid sha256`);
  }
  return [path, hash];
}

/**
 * Stream a `DeployState` into gzipped NDJSON bytes without ever allocating a single giant JS string.
 * Flushes lines into `zlib.createGzip()` in bounded ~64 KiB batches with backpressure.
 */
export async function encodeDeployStateNdjsonGz(state: DeployState): Promise<Uint8Array> {
  const gzip = createGzip();
  const compressed: Buffer[] = [];
  let streamError: unknown;
  const done = new Promise<void>((resolve, reject) => {
    gzip.on("data", (chunk: Buffer) => {
      compressed.push(chunk);
    });
    gzip.on("error", (err) => {
      streamError = err;
      reject(err);
    });
    gzip.on("end", resolve);
  });
  done.catch(() => {});

  const writeChunk = async (text: string) => {
    if (streamError) throw streamError;
    if (!gzip.write(text, "utf8")) {
      await once(gzip, "drain");
    }
  };

  const retiredAssetsObj =
    state.retired_assets && state.retired_assets.size > 0
      ? Object.fromEntries([...state.retired_assets.entries()].sort(([a], [b]) => a.localeCompare(b)))
      : undefined;
  const header: DeployStateHeader = {
    schema: STATE_SCHEMA_VERSION,
    sha: state.sha,
    digest: state.digest,
    run_id: state.run_id,
    updated_at: state.deployed_at,
    deployed_at: state.deployed_at,
    ...(state.signed_at !== undefined ? { signed_at: state.signed_at } : {}),
    file_count: state.files.size,
    ...(retiredAssetsObj ? { retired_assets: retiredAssetsObj } : {}),
  };

  try {
    let batch = `${JSON.stringify(header)}\n`;
    for (const [path, hash] of state.files) {
      batch += `${JSON.stringify([path, hash])}\n`;
      if (batch.length >= ENCODE_FLUSH_CHARS) {
        await writeChunk(batch);
        batch = "";
      }
    }
    if (batch.length > 0) {
      await writeChunk(batch);
    }
    gzip.end();
    await done;
    return Buffer.concat(compressed);
  } catch (err) {
    if (!gzip.destroyed) gzip.destroy();
    throw err;
  }
}

/**
 * Decode a gzipped NDJSON deploy manifest (`site/_deploy/state.ndjson.gz`) line-by-line via
 * `zlib.createGunzip()` into a `Map<string, string>` without materializing the full decompressed string.
 */
export async function decodeDeployStateNdjsonGz(input: Uint8Array | Readable): Promise<DeployState> {
  if (input instanceof Uint8Array && input.byteLength === 0) {
    throw new StateFormatError("state.ndjson.gz is empty");
  }
  const source = input instanceof Uint8Array ? Readable.from(sliceBytes(input)) : input;
  const gunzip = createGunzip({ chunkSize: 128 * 1024 });
  source.on("error", (err) => {
    if (!gunzip.destroyed) gunzip.destroy(err);
  });
  gunzip.on("close", () => {
    if (!source.destroyed) source.destroy();
  });
  source.pipe(gunzip);

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let carry = "";
  let lineNum = 0;
  let header: DeployStateHeader | undefined;
  let files: Map<string, string> | undefined;

  const maxLineChars = () => (lineNum === 0 ? MAX_STATE_HEADER_CHARS : MAX_STATE_LINE_CHARS);
  const processLine = (line: string) => {
    const cap = maxLineChars();
    if (line.length > cap) {
      throw new StateFormatError(`state.ndjson.gz line ${lineNum + 1} exceeds ${cap} chars`);
    }
    lineNum++;
    if (lineNum === 1) {
      header = parseHeader(line);
      files = new Map<string, string>();
      return;
    }
    const [path, hash] = parseEntry(line, lineNum);
    if (files!.size >= header!.file_count) {
      throw new StateFormatError(`state.ndjson.gz has more entries than declared file_count (${header!.file_count})`);
    }
    if (files!.has(path)) {
      throw new StateFormatError(`state.ndjson.gz has duplicate entry ${JSON.stringify(path)}`);
    }
    files!.set(path, hash);
  };

  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      let text: string;
      try {
        text = decoder.decode(chunk, { stream: true });
      } catch {
        throw new StateFormatError("state.ndjson.gz contains invalid UTF-8");
      }
      if (text.length === 0) continue;
      let start = 0;
      let nl = text.indexOf("\n");
      if (nl === -1) {
        const cap = maxLineChars();
        if (carry.length + text.length > cap) {
          throw new StateFormatError(`state.ndjson.gz line ${lineNum + 1} exceeds ${cap} chars`);
        }
        carry += text;
        continue;
      }
      const cap = maxLineChars();
      if (carry.length + nl > cap) {
        throw new StateFormatError(`state.ndjson.gz line ${lineNum + 1} exceeds ${cap} chars`);
      }
      processLine(carry + text.slice(0, nl));
      carry = "";
      start = nl + 1;
      while ((nl = text.indexOf("\n", start)) !== -1) {
        processLine(text.slice(start, nl));
        start = nl + 1;
      }
      if (start < text.length) {
        const rest = text.slice(start);
        if (rest.length > MAX_STATE_LINE_CHARS) {
          throw new StateFormatError(`state.ndjson.gz line ${lineNum + 1} exceeds ${MAX_STATE_LINE_CHARS} chars`);
        }
        carry = rest;
      }
    }
    let tail: string;
    try {
      tail = decoder.decode();
    } catch {
      throw new StateFormatError("state.ndjson.gz contains truncated UTF-8");
    }
    carry += tail;
  } catch (err) {
    if (err instanceof StateFormatError) throw err;
    throw new StateFormatError(`state.ndjson.gz gunzip failed (${(err as Error).message})`);
  } finally {
    source.unpipe(gunzip);
    if (!gunzip.destroyed) gunzip.destroy();
    if (!source.destroyed) source.destroy();
  }

  if (carry.length > 0) {
    throw new StateFormatError("state.ndjson.gz is truncated (missing trailing newline)");
  }
  if (!header || !files) {
    throw new StateFormatError("state.ndjson.gz is empty");
  }
  if (files.size !== header.file_count) {
    throw new StateFormatError(`state.ndjson.gz is truncated: expected ${header.file_count} files, got ${files.size}`);
  }
  return {
    sha: header.sha,
    run_id: header.run_id,
    digest: header.digest,
    deployed_at: header.deployed_at ?? header.updated_at,
    ...(header.signed_at !== undefined ? { signed_at: header.signed_at } : {}),
    files,
    ...(header.retired_assets ? { retired_assets: new Map(Object.entries(header.retired_assets)) } : {}),
  };
}
