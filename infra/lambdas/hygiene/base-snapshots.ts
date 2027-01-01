// Prebuilt base snapshots (2026-12-31, behind HYGIENE_BASE_SNAPSHOT_MODE / _WRITE, both off by default).
//
// A cold or reloading hygiene instance spends most of a full base load building the repo snapshot and the base
// validation index (`ensurePrepared`, about 89% of a `full-reload:cold`, median 422 s). The result depends only on the
// commit, the code and two policy keys, so one instance that built it can store it and the others restore it:
// a local run on real data (380,967 records) built it in 165 s and restored it in a fresh process in about 8 s.
//
// What is stored, under `base-snapshots/v<FORMAT>/<sha>/<codeHash>/<policyKeysHash>.bin` in the base-archives bucket:
//   - a 4 KiB header: JSON with the key's parts, the codec, sizes, the SHA-256 of the compressed body, the graph digest
//     and the writer; then
//   - the compressed body: the v8-serialized graph {snapshot, baseIndex, record table, side tables}, then the record
//     bodies the table points at (the LeanRecordCache spool, compacted to the live entries).
// v8 keeps object identity, Maps, Sets and typed arrays, but not prototypes (other than built-ins), frozen state,
// getters or null prototypes. The writer walks the whole graph first and refuses to write anything it could not
// restore exactly: every object must be a plain object, array, Map, Set, typed array, null-prototype object or an
// instance of a class registered in SNAPSHOT_CLASSES; no hidden, symbol or accessor properties (except record bodies);
// no sealed objects; the checkout root only in plain string values. The walk records, in side tables that travel in the
// same serialization (so they point at the same restored objects), which objects need a prototype back, which were
// frozen and which strings hold the checkout root, and computes a digest of the graph.
//
// A restore is all or nothing: the body is hashed while it streams and must match the header before anything is
// deserialized, and the restored graph only replaces a build once every fix-up has run. Any error, timeout or mismatch
// falls back to building, with the reason logged as `hygiene.base-snapshot`.
//
// The object is written once: one PUT with If-None-Match: * from a file (the bucket refuses every other PutObject,
// multipart included), so concurrent writers never overwrite each other. Neither the serialized graph (2.3 GB on real
// data, over Node's 2 GiB limit for one fs call) nor the compressed copy is ever held whole on the write path: the
// graph is serialized in pieces of DEFAULT_PIECE_OBJECTS objects (one serializer, so identity holds across pieces)
// that stream through the compressor into a temporary file, then the file streams to S3. The reader does hold the
// whole serialized graph while it deserializes (under 4 GiB: MAX_PAYLOAD_BYTES), copies every typed array out of it
// (CopyingDeserializer) and lets it go before the fix-ups. Writes and shadow restores stop short of the invocation's
// timeout, and a restore never runs beside a warm record cache (adapters.ts `prepareFromSnapshot`).
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as v8 from "node:v8";
import * as zlib from "node:zlib";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { BaseValidationIndex } from "../../../checker/src/base-validation-index.ts";
import { SimilarTexts } from "../../../checker/src/follow-ups.ts";
import {
  reattachSpooledRecord,
  withBodyReadsSuppressed,
  type LeanEntryError,
  type LeanRecordCache,
  type LeanRecordTable,
  type TextSpool,
} from "../../../checker/src/lean-records.ts";
import type { RecordFile } from "../../../checker/src/model.ts";
import type { RepoSnapshot } from "../../../checker/src/repo-snapshot.ts";
import type { S3ObjectStoreEffect } from "../lib/aws/s3.ts";
import type { Logger } from "../lib/env.ts";

/** Bump when the stored layout or the meaning of the graph changes: older objects are then never found. */
export const BASE_SNAPSHOT_FORMAT = 1;
export const BASE_SNAPSHOT_PREFIX = "base-snapshots/";
/** Bytes reserved for the header at the start of a stored object. */
export const HEADER_BYTES = 4096;
/** Largest single fs read/write or stream chunk the codec issues (Node refuses one fs call over 2 GiB). */
export const DEFAULT_CHUNK_BYTES = 8 << 20;
/** How long a writer's claim holds the others back (an instance that died stops blocking after this). */
export const WRITE_CLAIM_WINDOW_MS = 10 * 60_000;

/**
 * Largest serialized payload a writer produces or a reader accepts (real data: 2.31 GB). It must stay under 4 GiB:
 * Node's deserializer reports a typed array's position in the payload as a uint32 and aborts the process (a C++
 * CHECK in `DeserializerContext::ReadRawBytes`, src/node_serdes.cc, v22.x and v26.x) for one that starts past 4 GiB,
 * and the payload's last piece always holds typed arrays. A larger payload is skipped (writer) or refused before
 * its buffer is allocated (reader), never deserialized.
 */
export const MAX_PAYLOAD_BYTES = 2 ** 32 - 2 ** 26;
/** Snapshot reads and writes stop this long before the invocation's timeout. */
export const DEADLINE_RESERVE_MS = 60_000;
/** A shadow restore starts only with at least this much of the invocation left: the build still follows it. */
export const SHADOW_MIN_REMAINING_MS = 780_000;
/** A shadow restore computes the digest only with at least this much left after the restore. */
export const SHADOW_DIGEST_MIN_REMAINING_MS = 690_000;
/** The function's timeout, used when the invocation's own remaining time is not known. */
export const DEFAULT_INVOCATION_TIMEOUT_MS = 900_000;
/** Longest wait for a HEAD on the store before treating the snapshot as absent. */
export const EXISTS_TIMEOUT_MS = 5_000;
/**
 * A write already under way stops when RSS passes the starting limit by this much (checked once per piece): the
 * write's own cost is about 1.0-1.9 GB on real data (heap, external and V8's serializer memory, IMPL.md).
 */
export const WRITE_RSS_HEADROOM_MB = 2_048;
/**
 * Limits of the dedicated writer (a `hygiene.base-snapshot-write` invocation, main.ts). It holds no PR state, builds the
 * base after dropping any warm base, and lets go of the checkout's file buffers before it writes. On 2027-01-01 its
 * first run held 8,603 MB RSS after the build and a full collection; the write adds about 1.4-2.2 GB (the walk's side
 * tables, the pieces, V8's serializer memory; IMPL.md). It starts below maxRssMb (after a full collection) and stops
 * above abortRssMb, checked every WALK_CHECK_EVERY values of the walk and before every piece, 340 MB under the
 * function's 10,240 MB. No elapsed limit: the invocation's deadline still stops it.
 */
export const WRITER_LIMITS: WriteLimits = { maxRssMb: 9_000, abortRssMb: 9_900, maxElapsedMs: Number.POSITIVE_INFINITY };
/**
 * A writer request holds further requests for the same snapshot back for this window and the one before it (30-60
 * min): longer than a writer takes (build ~8 min, write ~2-4 min), so a writer that died is asked for again at most
 * about twice an hour per base.
 */
export const WRITER_REQUEST_WINDOW_MS = 30 * 60_000;
/** The async event a PR run sends to its own function to have a base it built stored by a dedicated writer. */
export const BASE_SNAPSHOT_WRITE_KIND = "hygiene.base-snapshot-write";
const HEADER_MAGIC = "HBSNAPH1";
const BODY_MAGIC = Buffer.from("HBSNAPB1", "latin1");
const END_MAGIC = Buffer.from("HBSNAPE1", "latin1");
const SHA = /^[a-f0-9]{40}$/;
const CODE_HASH = /^[A-Za-z0-9._-]{1,128}$/;
const HEX64 = /^[a-f0-9]{64}$/;

export type BaseSnapshotMode = "off" | "shadow" | "enforce";
export type BaseSnapshotCodec = "zstd" | "gzip";

// ---------------------------------------------------------------- settings

export interface BaseSnapshotSettings {
  /** off: nothing. shadow: sampled restores compared with the stored digest, then dropped. enforce: restore instead of build. */
  readonly mode: BaseSnapshotMode;
  /** Write a snapshot after a full build, once the run's gate result is posted. */
  readonly write: boolean;
  /** Share of cold or reloading runs that restore in shadow mode (0-1). */
  readonly shadowSample: number;
  /** Share of shadow restores that also compute the graph digest (0-1); the restore itself is always timed. */
  readonly digestSample: number;
  /** A write starts only when the process's RSS, after a full collection, is below this (MB). */
  readonly writeMaxRssMb: number;
  /** A write starts only when the invocation has run less than this (ms): the write must end inside the timeout. */
  readonly writeMaxElapsedMs: number;
  /** A restore that has not finished downloading and decoding by then falls back to the build (ms). */
  readonly restoreTimeoutMs: number;
  /** Enforce: a warm hop walk further ahead than this many commits restores the target's snapshot instead (0: never). */
  readonly walkMaxCommits: number;
  /** Compression for new snapshots: zstd when this Node has it (auto), or forced. */
  readonly codec: "auto" | BaseSnapshotCodec;
}

/** When a write may start and when one under way stops. PR runs use the settings; the dedicated writer WRITER_LIMITS. */
export interface WriteLimits {
  /** Start only below this RSS after a full collection (MB). */
  readonly maxRssMb: number;
  /** Stop a write under way above this RSS (MB). */
  readonly abortRssMb: number;
  /** Start only when the invocation has run less than this (ms). */
  readonly maxElapsedMs: number;
}

/** `{ kind: BASE_SNAPSHOT_WRITE_KIND, base_sha, requested_by }`: store the snapshot of `base_sha` (main.ts). */
export interface BaseSnapshotWriteRequest {
  readonly kind: typeof BASE_SNAPSHOT_WRITE_KIND;
  readonly base_sha?: unknown;
  readonly requested_by?: unknown;
}

export function isBaseSnapshotWriteRequest(e: unknown): e is BaseSnapshotWriteRequest {
  return typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === BASE_SNAPSHOT_WRITE_KIND;
}

/** The request's commit and a log-safe requester, or undefined when the commit is not a full SHA. */
export function parseBaseSnapshotWriteRequest(e: BaseSnapshotWriteRequest): { sha: string; requestedBy: string } | undefined {
  if (typeof e.base_sha !== "string" || !SHA.test(e.base_sha)) return undefined;
  const requestedBy = typeof e.requested_by === "string" ? e.requested_by.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 80) : "";
  return { sha: e.base_sha, requestedBy: requestedBy || "unknown" };
}

export const BASE_SNAPSHOT_ENV = [
  "HYGIENE_BASE_SNAPSHOT_MODE",
  "HYGIENE_BASE_SNAPSHOT_WRITE",
  "HYGIENE_BASE_SNAPSHOT_SHADOW_SAMPLE",
  "HYGIENE_BASE_SNAPSHOT_DIGEST_SAMPLE",
  "HYGIENE_BASE_SNAPSHOT_WRITE_MAX_RSS_MB",
  "HYGIENE_BASE_SNAPSHOT_WRITE_MAX_ELAPSED_MS",
  "HYGIENE_BASE_SNAPSHOT_RESTORE_TIMEOUT_MS",
  "HYGIENE_BASE_SNAPSHOT_WALK_MAX_COMMITS",
  "HYGIENE_BASE_SNAPSHOT_CODEC",
  "HYGIENE_BASE_SNAPSHOT_BUILD_ID",
] as const;

/**
 * Write-path ceiling on the RSS the write starts from; above it the write is skipped. Measured locally on real data
 * (IMPL.md): after the build the process holds about 7.4 GB of V8 heap plus external memory (4.4 GB heap, 3.0 GB
 * array buffers). The write adds 0.9 GB of heap and external memory at its peak (the walk's identity map and side
 * tables; pieces are ~10 MB), plus up to ~0.5 GB of V8 serializer memory that `process.memoryUsage()` does not show
 * (peak_malloced_memory), and macOS's footprint rose 1.9 GB over the write: budget 1.0-1.9 GB for it. macOS reported
 * RSS 4.2-4.7 GB for the built state because it compresses idle pages; on Linux the same state is likely nearer
 * 7.4 GB, and warm production runs reach ~9.4 GB RSS at p90, out of 10,240 MB. This default is deliberately
 * conservative: it may skip every write (logged as outcome "skip", reason "rss", with rss_mb) until
 * HYGIENE_BASE_SNAPSHOT_WRITE_MAX_RSS_MB is raised from what those logs show; never above ~8,000 (10,240 minus the
 * write's cost). A write under way stops at this limit plus WRITE_RSS_HEADROOM_MB.
 */
export const DEFAULT_WRITE_MAX_RSS_MB = 5_500;

export const DEFAULT_BASE_SNAPSHOT_SETTINGS: BaseSnapshotSettings = {
  mode: "off",
  write: false,
  shadowSample: 0.1,
  digestSample: 1,
  writeMaxRssMb: DEFAULT_WRITE_MAX_RSS_MB,
  // A write took 140-240 s locally (slower on Graviton, plus the upload) and stops at the deadline anyway.
  writeMaxElapsedMs: 450_000,
  restoreTimeoutMs: 180_000,
  walkMaxCommits: 250,
  codec: "auto",
};

function fraction(v: string | undefined, dflt: number, problems: string[], name: string): number {
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    problems.push(name);
    return dflt;
  }
  return n;
}

function bounded(v: string | undefined, dflt: number, min: number, max: number, problems: string[], name: string): number {
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    problems.push(name);
    return dflt;
  }
  return n;
}

/**
 * Settings from the environment. An invalid value never fails the handler: it falls back to the default (for the
 * mode and write switches, off) and is named in `problems` so the caller can log it.
 */
export function baseSnapshotSettingsFromEnv(env: Record<string, string | undefined>): { settings: BaseSnapshotSettings; problems: string[] } {
  const problems: string[] = [];
  const d = DEFAULT_BASE_SNAPSHOT_SETTINGS;
  const rawMode = env.HYGIENE_BASE_SNAPSHOT_MODE ?? "off";
  const mode: BaseSnapshotMode = rawMode === "off" || rawMode === "shadow" || rawMode === "enforce" ? rawMode : (problems.push("HYGIENE_BASE_SNAPSHOT_MODE"), "off");
  const rawWrite = env.HYGIENE_BASE_SNAPSHOT_WRITE ?? "off";
  const write = rawWrite === "on" ? true : rawWrite === "off" ? false : (problems.push("HYGIENE_BASE_SNAPSHOT_WRITE"), false);
  const rawCodec = env.HYGIENE_BASE_SNAPSHOT_CODEC ?? "auto";
  const codec = rawCodec === "auto" || rawCodec === "zstd" || rawCodec === "gzip" ? rawCodec : (problems.push("HYGIENE_BASE_SNAPSHOT_CODEC"), "auto");
  return {
    settings: {
      mode,
      write,
      shadowSample: fraction(env.HYGIENE_BASE_SNAPSHOT_SHADOW_SAMPLE, d.shadowSample, problems, "HYGIENE_BASE_SNAPSHOT_SHADOW_SAMPLE"),
      digestSample: fraction(env.HYGIENE_BASE_SNAPSHOT_DIGEST_SAMPLE, d.digestSample, problems, "HYGIENE_BASE_SNAPSHOT_DIGEST_SAMPLE"),
      writeMaxRssMb: bounded(env.HYGIENE_BASE_SNAPSHOT_WRITE_MAX_RSS_MB, d.writeMaxRssMb, 0, 10_240, problems, "HYGIENE_BASE_SNAPSHOT_WRITE_MAX_RSS_MB"),
      writeMaxElapsedMs: bounded(env.HYGIENE_BASE_SNAPSHOT_WRITE_MAX_ELAPSED_MS, d.writeMaxElapsedMs, 0, 900_000, problems, "HYGIENE_BASE_SNAPSHOT_WRITE_MAX_ELAPSED_MS"),
      restoreTimeoutMs: bounded(env.HYGIENE_BASE_SNAPSHOT_RESTORE_TIMEOUT_MS, d.restoreTimeoutMs, 1_000, 900_000, problems, "HYGIENE_BASE_SNAPSHOT_RESTORE_TIMEOUT_MS"),
      walkMaxCommits: bounded(env.HYGIENE_BASE_SNAPSHOT_WALK_MAX_COMMITS, d.walkMaxCommits, 0, 1_000_000, problems, "HYGIENE_BASE_SNAPSHOT_WALK_MAX_COMMITS"),
      codec,
    },
    problems,
  };
}

/** This process's Node and V8 versions: the stored payload is in V8's serialization format. */
export const RUNTIME_ID = `${process.version}/${process.versions.v8}`;

/**
 * The code part of the key: an explicit HYGIENE_BASE_SNAPSHOT_BUILD_ID, else a hash of the deployed bundle
 * (`$LAMBDA_TASK_ROOT/index.mjs`, one deterministic file holding all hygiene and checker code), else undefined, which
 * disables snapshots: without it a snapshot built by other code could be restored. Either way it also covers the
 * Node and V8 versions (`runtime`): AWS patches the nodejs22.x runtime without a new bundle, and a snapshot is only
 * restored by the runtime that wrote it.
 */
export function resolveCodeHash(env: Record<string, string | undefined>, read: (path: string) => Buffer = readFileSync, runtime: string = RUNTIME_ID): string | undefined {
  const rt = createHash("sha256").update(runtime).digest("hex").slice(0, 12);
  const explicit = env.HYGIENE_BASE_SNAPSHOT_BUILD_ID;
  if (explicit !== undefined && explicit !== "") return CODE_HASH.test(explicit) && explicit.length <= 100 ? `${explicit}.rt-${rt}` : undefined;
  const root = env.LAMBDA_TASK_ROOT;
  if (!root) return undefined;
  try {
    return `bundle-${createHash("sha256").update(read(join(root, "index.mjs"))).update("\u0000").update(runtime).digest("hex").slice(0, 32)}`;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- keys

export interface BaseSnapshotKeyParts {
  readonly sha: string;
  readonly codeHash: string;
  readonly policyKeysHash: string;
}

/** Hash of the two policy keys a base index depends on (`BaseArchiveCache.matchesPolicy` compares the same two). */
export function policyKeysHash(linkTypesKey: string, followUpPolicyKey: string): string {
  return createHash("sha256").update(`${linkTypesKey}\n${followUpPolicyKey}`).digest("hex");
}

export function baseSnapshotKey(k: BaseSnapshotKeyParts): string {
  if (!SHA.test(k.sha)) throw new Error("base snapshot: not a commit SHA");
  if (!CODE_HASH.test(k.codeHash)) throw new Error("base snapshot: bad code hash");
  if (!HEX64.test(k.policyKeysHash)) throw new Error("base snapshot: bad policy hash");
  return `${BASE_SNAPSHOT_PREFIX}v${BASE_SNAPSHOT_FORMAT}/${k.sha}/${k.codeHash}/${k.policyKeysHash}.bin`;
}

// ---------------------------------------------------------------- errors

/** Why a snapshot was not used or not written; `reason` is a short fixed token for the log line. */
export class BaseSnapshotError extends Error {
  constructor(readonly reason: string, detail?: string) {
    super(`base snapshot: ${reason}${detail ? ` (${detail})` : ""}`);
    this.name = "BaseSnapshotError";
  }
}

/** A short, fixed-form reason for a log line: the BaseSnapshotError reason, an error code or an error name. */
export function snapshotFailureReason(e: unknown): string {
  if (e instanceof BaseSnapshotError) return e.reason;
  const code = (e as { code?: unknown })?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code)) return `error:${code}`;
  const name = (e as { name?: unknown })?.name;
  return typeof name === "string" && /^[A-Za-z.]{1,60}$/.test(name) ? `error:${name}` : "error";
}

// ---------------------------------------------------------------- graph walk

/**
 * Classes whose instances may appear in a base graph, by a stable name (bundlers may rename classes). An instance is
 * restored as a plain object with the same own enumerable properties and gets this prototype back. Register a class
 * only when that is all its instances hold: no private (#) fields, no hidden or accessor properties.
 */
export const SNAPSHOT_CLASSES: ReadonlyMap<string, object> = new Map<string, object>([["SimilarTexts", SimilarTexts.prototype]]);

const TYPED_PROTOS: ReadonlySet<object> = new Set<object>([
  Int8Array.prototype, Uint8Array.prototype, Uint8ClampedArray.prototype, Int16Array.prototype, Uint16Array.prototype,
  Int32Array.prototype, Uint32Array.prototype, Float32Array.prototype, Float64Array.prototype, BigInt64Array.prototype,
  BigUint64Array.prototype, Buffer.prototype,
]);

const NULL_PROTO = "null";

export interface GraphSurveyOptions {
  /** The checkout root: strings holding it are listed (writer) and normalized in the digest. */
  readonly root: string;
  /** Compute the digest. */
  readonly digest: boolean;
  /** Writer: check every object can be restored exactly and collect the side tables. */
  readonly collect: boolean;
  /** Spool-backed records: their `body` getter is expected (and read for the digest). */
  readonly records?: ReadonlySet<object>;
  readonly classes?: ReadonlyMap<string, object>;
  /** Objects per identity-map shard (tests). */
  readonly shardObjects?: number;
  /** Called every WALK_CHECK_EVERY values visited; may throw to stop the walk (the writer's RSS and deadline checks). */
  readonly checkpoint?: () => void;
}

/** How many values the walk visits between `checkpoint` calls (~11 million objects in a real base). */
export const WALK_CHECK_EVERY = 1 << 16;

export interface GraphSurvey {
  readonly objects: number;
  readonly digest?: string;
  /** Objects whose prototype must be put back, by class name (`null` for null-prototype objects). */
  readonly protos: [string, object[]][];
  /** Objects that were frozen (records excepted: they are frozen when their body is reattached). */
  readonly frozen: object[];
  /** [container, key] of every string value holding the root (key: property, index or Map key). */
  readonly rootRefs: [object, unknown][];
  /**
   * Non-enumerable data properties, which v8 drops: [object, name, value, flags] (flags: 1 writable, 2 configurable).
   * One real case: `FindingBundle.witnessRaw` (checker/src/loader.ts keeps it out of JSON, validation reads it).
   */
  readonly hidden: [object, string, unknown, number][];
  /**
   * Writer: every object, children before parents (a DFS post-order), so the serializer can write the graph in
   * small pieces that each refer back to objects already written.
   */
  readonly postOrder: object[];
}

const CLOSE_ARRAY = { close: "]" };
const CLOSE_OBJECT = { close: "}" };

/**
 * Object → number, for more objects than one Map holds: V8 refuses a Map past 2^24 (16,777,216) entries ("Map
 * maximum size exceeded"), and a real base already has 10.8 million objects. Shards of SHARD_OBJECTS each.
 */
export class ObjectIds {
  static readonly SHARD_OBJECTS = 1 << 23;
  private readonly shards: Map<object, number>[] = [new Map()];
  private count = 0;

  constructor(private readonly shardObjects = ObjectIds.SHARD_OBJECTS) {}

  get size(): number {
    return this.count;
  }

  get(o: object): number | undefined {
    for (const m of this.shards) {
      const id = m.get(o);
      if (id !== undefined) return id;
    }
    return undefined;
  }

  /** Numbers `o` (not yet numbered) with the next id. */
  add(o: object): number {
    let last = this.shards[this.shards.length - 1]!;
    if (last.size >= this.shardObjects) this.shards.push((last = new Map()));
    last.set(o, this.count);
    return this.count++;
  }
}

/** A typed array or array's own property names past its elements and `length` (none for anything restorable). */
function extraOwnNames(v: object, elements: number): boolean {
  const names = Object.getOwnPropertyNames(v);
  if (Array.isArray(v)) return names[names.length - 1] !== "length" || names.length > elements + 1;
  return names.length !== elements;
}

/**
 * Walks every object reachable from `roots` once (iteratively: the graph is ~11 million objects deep in places), in a
 * fixed order: object keys in own order, Map and Set entries in insertion order, arrays by index. The digest covers
 * types, prototype names, keys, values, typed-array bytes, shared references (as back-references) and record bodies,
 * with the checkout root replaced by a token so the same base checked out elsewhere digests the same.
 */
export function surveyGraph(roots: readonly unknown[], o: GraphSurveyOptions): GraphSurvey {
  const classes = o.classes ?? SNAPSHOT_CLASSES;
  const nameByProto = new Map<object, string>();
  for (const [name, proto] of classes) nameByProto.set(proto, name);
  const records = o.records;
  const root = o.root;
  const hash = o.digest ? createHash("sha256") : undefined;
  let pending = "";
  const put = hash
    ? (s: string) => {
        pending += s;
        if (pending.length > 1 << 16) {
          hash.update(pending);
          pending = "";
        }
      }
    : () => {};
  const putBytes = (b: Uint8Array) => {
    if (!hash) return;
    if (pending) hash.update(pending);
    pending = "";
    hash.update(b);
  };
  const ids = new ObjectIds(o.shardObjects);
  const protoLists = new Map<string, object[]>();
  const frozen: object[] = [];
  const rootRefs: [object, unknown][] = [];
  const hidden: [object, string, unknown, number][] = [];
  const postOrder: object[] = [];
  /** Containers whose children are being visited; each is done when its close marker comes off the stack. */
  const open: object[] = [];
  const refuse = (reason: string): never => {
    throw new BaseSnapshotError("unsupported-graph", reason);
  };
  const hasRoot = (s: string) => root !== "" && s.includes(root);
  const norm = (s: string) => (hasRoot(s) ? s.split(root).join("\u0000ROOT\u0000") : s);
  /** A child value about to be visited: strings holding the root are listed with where they sit. */
  const noteChild = (container: object, key: unknown, value: unknown) => {
    if (o.collect && typeof value === "string" && hasRoot(value)) rootRefs.push([container, key]);
  };
  const noKeyRoot = (k: unknown, where: string) => {
    if (o.collect && typeof k === "string" && hasRoot(k)) refuse(`root-in-${where}`);
  };
  const listProto = (name: string, v: object) => {
    if (!o.collect) return;
    let list = protoLists.get(name);
    if (!list) protoLists.set(name, (list = []));
    list.push(v);
  };
  const stack: unknown[] = [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
  let sinceCheck = 0;
  while (stack.length > 0) {
    if (o.checkpoint && ++sinceCheck >= WALK_CHECK_EVERY) {
      sinceCheck = 0;
      o.checkpoint();
    }
    const v = stack.pop();
    if (v === CLOSE_ARRAY || v === CLOSE_OBJECT) {
      put((v as { close: string }).close);
      const done = open.pop()!;
      if (o.collect) postOrder.push(done);
      continue;
    }
    switch (typeof v) {
      case "string": {
        const n = norm(v);
        put(`s${n.length}:`);
        put(n);
        continue;
      }
      case "number":
        put(`n${Object.is(v, -0) ? "-0" : String(v)};`);
        continue;
      case "boolean":
        put(v ? "T" : "F");
        continue;
      case "undefined":
        put("U");
        continue;
      case "bigint":
        put(`b${v};`);
        continue;
      case "symbol":
      case "function":
        refuse(typeof v);
        continue;
    }
    if (v === null) {
      put("N");
      continue;
    }
    const obj = v as object;
    const prior = ids.get(obj);
    if (prior !== undefined) {
      put(`r${prior};`);
      continue;
    }
    ids.add(obj);
    const proto = Object.getPrototypeOf(obj) as object | null;
    const isRecord = records !== undefined && records.has(obj);
    if (o.collect && !Object.isExtensible(obj)) {
      if (!Object.isFrozen(obj)) refuse("sealed");
      if (!isRecord) frozen.push(obj);
    }
    // v8 keeps an array's named properties but this walk would neither digest nor rewrite them, and it drops any
    // own property of a Map, Set or typed array: the writer refuses all of them.
    const builtIn = proto === Array.prototype ? "array" : proto === Map.prototype ? "map" : proto === Set.prototype ? "set" : proto !== null && TYPED_PROTOS.has(proto) ? "typed-array" : undefined;
    if (o.collect && builtIn !== undefined) {
      if (Object.getOwnPropertySymbols(obj).length !== 0) refuse(`${builtIn}-property`);
      const extra = builtIn === "array" ? extraOwnNames(obj, (obj as unknown[]).length)
        : builtIn === "typed-array" ? extraOwnNames(obj, (obj as Uint8Array).length)
        : Object.getOwnPropertyNames(obj).length !== 0;
      if (extra) refuse(`${builtIn}-property`);
    }
    if (proto === Array.prototype) {
      const a = obj as unknown[];
      put(`A${a.length}[`);
      stack.push(CLOSE_ARRAY);
      open.push(a);
      for (let i = a.length - 1; i >= 0; i--) {
        const x = a[i];
        noteChild(a, i, x);
        stack.push(x);
      }
      continue;
    }
    if (proto === Map.prototype) {
      const m = obj as Map<unknown, unknown>;
      put(`M${m.size}{`);
      stack.push(CLOSE_OBJECT);
      open.push(m);
      const items: unknown[] = [];
      for (const [k, x] of m) {
        noKeyRoot(k, "map-key");
        noteChild(m, k, x);
        items.push(k, x);
      }
      for (let i = items.length - 1; i >= 0; i--) stack.push(items[i]);
      continue;
    }
    if (proto === Set.prototype) {
      const s = obj as Set<unknown>;
      put(`S${s.size}{`);
      stack.push(CLOSE_OBJECT);
      open.push(s);
      const items: unknown[] = [];
      for (const x of s) {
        noKeyRoot(x, "set");
        items.push(x);
      }
      for (let i = items.length - 1; i >= 0; i--) stack.push(items[i]);
      continue;
    }
    if (proto !== null && TYPED_PROTOS.has(proto)) {
      const t = obj as Uint8Array;
      put(`V${Object.prototype.toString.call(t)}${t.byteLength}:`);
      putBytes(new Uint8Array(t.buffer, t.byteOffset, t.byteLength));
      if (o.collect) postOrder.push(t);
      continue;
    }
    let cname: string;
    if (proto === Object.prototype) cname = "Object";
    else if (proto === null) {
      cname = NULL_PROTO;
      listProto(NULL_PROTO, obj);
    } else {
      const name = nameByProto.get(proto);
      if (name === undefined) {
        const ctor = (proto as { constructor?: { name?: unknown } }).constructor?.name;
        return refuse(`class:${typeof ctor === "string" && /^[A-Za-z0-9_$]{1,60}$/.test(ctor) ? ctor : "?"}`);
      }
      cname = name;
      listProto(name, obj);
    }
    const keys = Object.keys(obj);
    // Non-enumerable properties are rare (one object in 10.8 million on real data) and v8 drops them: they are
    // digested after the enumerable ones, and the writer lists them to define again on restore.
    const names = Object.getOwnPropertyNames(obj);
    let hiddenNames: string[] | undefined;
    if (names.length !== keys.length) {
      const enumerable = new Set(keys);
      hiddenNames = names.filter((k) => !enumerable.has(k));
    }
    if (o.collect) {
      if (Object.getOwnPropertySymbols(obj).length !== 0) refuse("symbol-property");
      for (const k of keys) {
        noKeyRoot(k, "key");
        const d = Object.getOwnPropertyDescriptor(obj, k)!;
        if ((d.get || d.set) && !(isRecord && k === "body")) refuse("accessor");
      }
    }
    put(`O${cname}${keys.length}${hiddenNames ? `+${hiddenNames.length}` : ""}{`);
    stack.push(CLOSE_OBJECT);
    open.push(obj);
    const rec = obj as Record<string, unknown>;
    if (hiddenNames) {
      for (let i = hiddenNames.length - 1; i >= 0; i--) {
        const k = hiddenNames[i]!;
        const d = Object.getOwnPropertyDescriptor(obj, k)!;
        if (o.collect) {
          noKeyRoot(k, "key");
          if (d.get || d.set) refuse("hidden-accessor");
          if (typeof d.value === "string" && hasRoot(d.value)) refuse("root-in-hidden");
          hidden.push([obj, k, d.value, (d.writable ? 1 : 0) | (d.configurable ? 2 : 0)]);
        }
        stack.push(d.value);
        stack.push(`\u0000hidden:${k}`);
      }
    }
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i]!;
      const x = rec[k];
      noteChild(obj, k, x);
      stack.push(x);
      stack.push(k);
    }
  }
  if (hash && pending) hash.update(pending);
  return {
    objects: ids.size,
    ...(hash ? { digest: hash.digest("hex") } : {}),
    protos: [...protoLists],
    frozen,
    rootRefs,
    hidden,
    postOrder,
  };
}

// ---------------------------------------------------------------- payload

/** The record table as stored: bodies at offsets in the snapshot's own body section. */
export interface StoredTable {
  paths: string[];
  digests: string[];
  recs: (RecordFile<unknown> | null)[];
  errors: (LeanEntryError | null)[];
  at: Float64Array;
  length: Float64Array;
}

export interface SnapshotPayload {
  format: number;
  root: string;
  snapshot: RepoSnapshot;
  baseIndex: BaseValidationIndex;
  table: StoredTable;
  protos: [string, object[]][];
  frozen: object[];
  rootRefs: [object, unknown][];
  hidden: [object, string, unknown, number][];
}

/** The part of a table the digest covers (offsets differ between writer and reader). */
function digestRoots(snapshot: RepoSnapshot, baseIndex: BaseValidationIndex, t: Pick<StoredTable, "paths" | "digests" | "recs" | "errors">): unknown[] {
  return [snapshot, baseIndex, t.paths, t.digests, t.recs, t.errors];
}

/** Contiguous spool ranges holding the table's bodies, in spool order, and each entry's offset once compacted. */
export function compactBodies(at: readonly number[], length: readonly number[]): { runs: [number, number][]; newAt: Float64Array; bytes: number } {
  const order: number[] = [];
  for (let i = 0; i < at.length; i++) if (length[i]! > 0) order.push(i);
  order.sort((a, b) => at[a]! - at[b]!);
  const newAt = new Float64Array(at.length);
  const runs: [number, number][] = [];
  let out = 0;
  let prevEnd = -1;
  for (const i of order) {
    const a = at[i]!;
    const n = length[i]!;
    if (a < prevEnd) throw new BaseSnapshotError("overlapping-bodies");
    if (a === prevEnd && runs.length > 0) runs[runs.length - 1]![1] += n;
    else runs.push([a, n]);
    newAt[i] = out;
    out += n;
    prevEnd = a + n;
  }
  return { runs, newAt, bytes: out };
}

/** [start, end) ranges of at most `chunk` bytes covering `total` bytes. */
export function* chunkRanges(total: number, chunk: number): Generator<[number, number]> {
  if (!(chunk > 0)) throw new Error("chunk size must be positive");
  for (let s = 0; s < total; s += chunk) yield [s, Math.min(total, s + chunk)];
}

/** Writes all of `buf` at `position` in at most `chunk`-byte calls. */
export function writeAllChunked(fd: number, buf: Uint8Array, position: number, chunk = DEFAULT_CHUNK_BYTES): void {
  for (const [s, e] of chunkRanges(buf.byteLength, chunk)) {
    for (let off = s; off < e;) off += writeSync(fd, buf, off, e - off, position + off);
  }
}

function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

export interface EncodeInput {
  readonly sha: string;
  readonly snapshot: RepoSnapshot;
  readonly baseIndex: BaseValidationIndex;
  readonly table: LeanRecordTable;
  readonly classes?: ReadonlyMap<string, object>;
  /**
   * Runs between the walk and the serialization: the writer collects garbage there, so the walk's identity map
   * (one entry per object, ~11 million on real data) is gone before serialization starts.
   */
  readonly beforeSerialize?: () => void;
  /** Objects per serialized piece (default DEFAULT_PIECE_OBJECTS). */
  readonly pieceObjects?: number;
  /**
   * Runs during the graph walk (every WALK_CHECK_EVERY values) and before each piece is serialized; throws to stop the
   * write (the writer's deadline and memory checks).
   */
  readonly beforePiece?: () => void;
  /** Largest payload to produce (default MAX_PAYLOAD_BYTES): past it, pieces() throws BaseSnapshotError("too-large"). */
  readonly maxPayloadBytes?: number;
}

/** Objects per serialized piece: about 10 MB of serialized graph on real data. */
export const DEFAULT_PIECE_OBJECTS = 50_000;

export interface EncodedGraph {
  /**
   * The v8-serialized payload, produced piece by piece while it is read (the graph must not change meanwhile): one
   * serializer writes every object in post-order in batches and hands over its buffer after each batch, so object
   * identity holds across pieces and no more than one piece is in memory. The last piece is the payload itself
   * (graph roots and side tables, mostly back-references). Throws while producing pieces if the graph turns out not
   * to be restorable (a spool-backed record the table does not list).
   */
  pieces(): Generator<Buffer>;
  /** Filled in as `pieces()` runs: total payload bytes, batches before the payload value, serialization time. */
  readonly stats: { payloadBytes: number; batches: number; serializeMs: number };
  /** Spool ranges of the bodies, in the order they are stored. */
  readonly runs: [number, number][];
  readonly spool: TextSpool;
  readonly spoolBytes: number;
  readonly digest: string;
  readonly objects: number;
  readonly records: number;
  readonly walkMs: number;
}

/**
 * Checks a base graph and prepares its serialization. Throws BaseSnapshotError("unsupported-graph", ...) when
 * anything in it could not be restored exactly; nothing is written then.
 */
export function encodeGraph(input: EncodeInput, now: () => number = () => performance.now()): EncodedGraph {
  const { snapshot, baseIndex, table } = input;
  const root = snapshot.root;
  if (typeof root !== "string" || root === "") throw new BaseSnapshotError("unsupported-graph", "no-root");
  const t0 = now();
  const recSet = new Set<object>();
  let spooled = 0;
  for (let i = 0; i < table.recs.length; i++) {
    const rec = table.recs[i];
    if (rec) {
      recSet.add(rec);
      if (table.length[i]! > 0) spooled++;
    }
  }
  const survey = surveyGraph(digestRoots(snapshot, baseIndex, table), { root, digest: true, collect: true, records: recSet, classes: input.classes, checkpoint: input.beforePiece });
  const compact = compactBodies(table.at, table.length);
  let postOrder: object[] | undefined = survey.postOrder;
  const payload: SnapshotPayload = {
    format: BASE_SNAPSHOT_FORMAT,
    root,
    snapshot,
    baseIndex,
    table: {
      paths: table.paths,
      digests: table.digests,
      recs: table.recs,
      errors: table.errors,
      at: compact.newAt,
      length: Float64Array.from(table.length),
    },
    protos: survey.protos,
    frozen: survey.frozen,
    rootRefs: survey.rootRefs,
    hidden: survey.hidden,
  };
  const walkMs = now() - t0;
  input.beforeSerialize?.();
  const stats = { payloadBytes: 0, batches: 0, serializeMs: 0 };
  const per = input.pieceObjects ?? DEFAULT_PIECE_OBJECTS;
  if (!(per > 0)) throw new Error("piece size must be positive");
  let started = false;
  return {
    stats,
    runs: compact.runs,
    spool: table.spool,
    spoolBytes: compact.bytes,
    digest: survey.digest!,
    objects: survey.objects,
    records: table.paths.length,
    walkMs,
    *pieces() {
      if (started || !postOrder) throw new Error("base snapshot: pieces() runs once");
      started = true;
      const ser = new v8.DefaultSerializer();
      ser.writeHeader();
      let suppressed = 0;
      // Every record body is read as "" while serializing (only inside these synchronous calls): the bodies travel
      // in the body section. A spool-backed record the table does not list would lose its body, so the count of
      // suppressed reads must match the table exactly.
      const maxPayload = input.maxPayloadBytes ?? MAX_PAYLOAD_BYTES;
      const piece = (value: unknown): Buffer => {
        input.beforePiece?.();
        const t = now();
        const r = withBodyReadsSuppressed(() => {
          ser.writeValue(value);
          return ser.releaseBuffer();
        });
        suppressed += r.suppressedReads;
        stats.serializeMs += now() - t;
        stats.payloadBytes += r.value.length;
        if (stats.payloadBytes > maxPayload) throw new BaseSnapshotError("too-large", `payload-over:${maxPayload}`);
        return r.value;
      };
      for (let i = 0; i < postOrder.length; i += per) {
        const batch = postOrder.slice(i, i + per);
        stats.batches++;
        yield piece(batch);
      }
      postOrder = undefined;
      const last = piece(payload);
      if (suppressed !== spooled) throw new BaseSnapshotError("unsupported-graph", `spooled-records:${suppressed}/${spooled}`);
      yield last;
    },
  };
}

/**
 * The uncompressed body: magic; the payload's pieces, each as its length and bytes (in chunks), then a zero
 * length; the body-section length; the bodies (read from the spool chunk by chunk); end magic. No chunk is larger
 * than `chunk` bytes.
 */
export function* bodyFrames(g: Pick<EncodedGraph, "pieces" | "runs" | "spool" | "spoolBytes">, chunk = DEFAULT_CHUNK_BYTES): Generator<Buffer> {
  yield BODY_MAGIC;
  for (const p of g.pieces()) {
    yield u64(p.length);
    for (const [s, e] of chunkRanges(p.length, chunk)) yield p.subarray(s, e);
  }
  yield u64(0);
  yield u64(g.spoolBytes);
  for (const [at, n] of g.runs) {
    for (const [s, e] of chunkRanges(n, chunk)) {
      const b = Buffer.allocUnsafe(e - s);
      g.spool.readInto(at + s, e - s, b);
      yield b;
    }
  }
  yield END_MAGIC;
}

/** An encoded graph from one already serialized payload (tests and tools; `batches` 0). */
export function singlePiece(payload: Buffer, rest: Pick<EncodedGraph, "runs" | "spool" | "spoolBytes">): Pick<EncodedGraph, "pieces" | "runs" | "spool" | "spoolBytes" | "stats"> {
  return { ...rest, stats: { payloadBytes: payload.length, batches: 0, serializeMs: 0 }, *pieces() { yield payload; } };
}

function zstdAvailable(): boolean {
  return typeof (zlib as { createZstdCompress?: unknown }).createZstdCompress === "function"
    && typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === "function";
}

export function pickCodec(setting: BaseSnapshotSettings["codec"]): BaseSnapshotCodec {
  if (setting === "gzip") return "gzip";
  if (zstdAvailable()) return "zstd";
  if (setting === "zstd") throw new BaseSnapshotError("codec-unavailable", "zstd");
  return "gzip";
}

function compressor(codec: BaseSnapshotCodec): zlib.Gzip | NodeJS.ReadWriteStream {
  if (codec === "zstd") {
    const z = zlib as unknown as { createZstdCompress(o: object): NodeJS.ReadWriteStream; constants: Record<string, number> };
    return z.createZstdCompress({ params: { [z.constants.ZSTD_c_compressionLevel!]: 3 } });
  }
  return zlib.createGzip({ level: 1 });
}

function decompressor(codec: BaseSnapshotCodec): NodeJS.ReadWriteStream {
  if (codec === "zstd") {
    if (!zstdAvailable()) throw new BaseSnapshotError("codec-unavailable", "zstd");
    return (zlib as unknown as { createZstdDecompress(): NodeJS.ReadWriteStream }).createZstdDecompress();
  }
  if (codec === "gzip") return zlib.createGunzip();
  throw new BaseSnapshotError("codec-unknown");
}

export interface SnapshotHeader extends BaseSnapshotKeyParts {
  readonly format: number;
  readonly codec: BaseSnapshotCodec;
  /** Bytes of the compressed body (the stored object minus this header). */
  readonly compressedBytes: number;
  /** SHA-256 (hex) of the compressed body. */
  readonly compressedSha256: string;
  readonly uncompressedBytes: number;
  readonly payloadBytes: number;
  /** Serialized values before the payload value (the post-order batches). */
  readonly batches: number;
  /** Length-prefixed payload pieces in the body (batches + 1, or fewer for a payload written as one piece). */
  readonly pieces: number;
  readonly spoolBytes: number;
  readonly records: number;
  readonly objects: number;
  /** Digest of the graph (`surveyGraph`), checked by shadow restores. */
  readonly digest: string;
  /** The run that wrote it (its GitHub delivery ID). */
  readonly writer: string;
  readonly writtenAt: string;
}

/**
 * Writes the stored object to `file`: the header (padded to HEADER_BYTES) and the compressed body, streamed from
 * `frames` with back-pressure, hashing the compressed bytes as they are written.
 */
export async function writeSnapshotFile(
  file: string,
  frames: Iterable<Buffer> | AsyncIterable<Buffer>,
  /** Read once the body is written (payload sizes are known only then). */
  header: () => Omit<SnapshotHeader, "compressedBytes" | "compressedSha256" | "uncompressedBytes">,
  chunk = DEFAULT_CHUNK_BYTES,
  /** Runs for every compressed chunk written; throws to stop the write (the writer's deadline). */
  check?: () => void,
): Promise<SnapshotHeader> {
  const codec = header().codec;
  const fd = openSync(file, "w", 0o600);
  try {
    const hash = createHash("sha256");
    let position = HEADER_BYTES;
    let uncompressed = 0;
    const counted = async function* () {
      for await (const f of frames as AsyncIterable<Buffer>) {
        uncompressed += f.length;
        yield f;
      }
    };
    const sink = new Writable({
      write(c: Buffer, _enc, cb) {
        try {
          check?.();
          hash.update(c);
          writeAllChunked(fd, c, position, chunk);
          position += c.length;
          cb();
        } catch (e) {
          cb(e as Error);
        }
      },
    });
    // One frame queued at a time (frames are up to `chunk` bytes; the default of 16 queued 100-130 MB on real data).
    await pipeline(Readable.from(counted(), { highWaterMark: 1 }), compressor(codec), sink);
    const full: SnapshotHeader = { ...header(), compressedBytes: position - HEADER_BYTES, compressedSha256: hash.digest("hex"), uncompressedBytes: uncompressed };
    writeAllChunked(fd, encodeHeader(full), 0, chunk);
    return full;
  } finally {
    closeSync(fd);
  }
}

export function encodeHeader(h: SnapshotHeader): Buffer {
  const json = Buffer.from(JSON.stringify(h), "utf8");
  if (json.length > HEADER_BYTES - 12) throw new BaseSnapshotError("header-too-large");
  const out = Buffer.alloc(HEADER_BYTES);
  out.write(HEADER_MAGIC, 0, "latin1");
  out.writeUInt32LE(json.length, 8);
  json.copy(out, 12);
  return out;
}

function isCount(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

/** Parses and checks a header against the key it was read under. Any mismatch is "not found". */
export function parseHeader(buf: Buffer, expect: BaseSnapshotKeyParts): SnapshotHeader {
  if (buf.length < HEADER_BYTES || buf.toString("latin1", 0, 8) !== HEADER_MAGIC) throw new BaseSnapshotError("bad-header");
  const n = buf.readUInt32LE(8);
  if (n > HEADER_BYTES - 12) throw new BaseSnapshotError("bad-header");
  let h: SnapshotHeader;
  try {
    h = JSON.parse(buf.toString("utf8", 12, 12 + n)) as SnapshotHeader;
  } catch {
    throw new BaseSnapshotError("bad-header");
  }
  if (!h || typeof h !== "object") throw new BaseSnapshotError("bad-header");
  if (h.format !== BASE_SNAPSHOT_FORMAT) throw new BaseSnapshotError("format-mismatch");
  if (h.sha !== expect.sha) throw new BaseSnapshotError("sha-mismatch");
  if (h.codeHash !== expect.codeHash) throw new BaseSnapshotError("code-mismatch");
  if (h.policyKeysHash !== expect.policyKeysHash) throw new BaseSnapshotError("policy-mismatch");
  if (h.codec !== "zstd" && h.codec !== "gzip") throw new BaseSnapshotError("codec-unknown");
  if (![h.compressedBytes, h.uncompressedBytes, h.payloadBytes, h.batches, h.pieces, h.spoolBytes, h.records, h.objects].every(isCount) || typeof h.compressedSha256 !== "string" || !HEX64.test(h.compressedSha256) || typeof h.digest !== "string") {
    throw new BaseSnapshotError("bad-header");
  }
  if (h.pieces < 1 || h.batches >= h.pieces || h.uncompressedBytes !== 8 + 8 * (h.pieces + 1) + h.payloadBytes + 8 + h.spoolBytes + 8) throw new BaseSnapshotError("bad-header");
  if (h.payloadBytes > MAX_PAYLOAD_BYTES) throw new BaseSnapshotError("too-large");
  return h;
}

/** Stops reading a source that will not be consumed (a stream, or any async iterator). */
function closeSource(s: AsyncIterable<Uint8Array> | undefined): void {
  if (!s) return;
  const d = (s as { destroy?: () => void }).destroy;
  if (typeof d === "function") {
    d.call(s);
    return;
  }
  const cancel = (s as { cancel?: () => Promise<void> }).cancel;
  if (typeof cancel === "function") void cancel.call(s).catch(() => undefined);
}

/** Fails a stalled or slow source: every `next()` races the overall deadline. */
async function* withDeadline<T>(src: AsyncIterable<T>, deadline: number, now: () => number): AsyncGenerator<T> {
  const it = src[Symbol.asyncIterator]();
  try {
    for (;;) {
      const left = deadline - now();
      if (left <= 0) throw new BaseSnapshotError("timeout");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([
        it.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BaseSnapshotError("timeout")), left);
        }),
      ]).finally(() => clearTimeout(timer));
      if (r.done) return;
      yield r.value;
    }
  } finally {
    void it.return?.()?.catch?.(() => undefined);
  }
}

export interface DecodedBody {
  readonly header: SnapshotHeader;
  /** The serialized payload; the restore sets this to undefined once it is deserialized, so it can be collected. */
  payload: Buffer | undefined;
  readonly downloadMs: number;
}

/**
 * Reads a stored object: header (checked against `expect`), then the compressed body, which is hashed, decompressed
 * and split into the payload buffer and the body section (written to `spool` as it arrives). The SHA-256, sizes and
 * framing must all match before this returns; nothing is deserialized here.
 */
export async function decodeSnapshotBody(
  source: AsyncIterable<Uint8Array>,
  expect: BaseSnapshotKeyParts,
  spool: TextSpool,
  o: { deadline: number; now?: () => number },
): Promise<DecodedBody> {
  const now = o.now ?? (() => performance.now());
  const t0 = now();
  const timed = withDeadline(source, o.deadline, now);
  try {
    return await decodeFrom(timed, expect, spool, now, t0);
  } finally {
    // Closes the source when decoding stopped early (a bad header, a mismatch, a timeout).
    await timed.return(undefined).catch(() => undefined);
  }
}

async function decodeFrom(
  timed: AsyncGenerator<Uint8Array>,
  expect: BaseSnapshotKeyParts,
  spool: TextSpool,
  now: () => number,
  t0: number,
): Promise<DecodedBody> {
  const head: Buffer[] = [];
  let headBytes = 0;
  let rest: Uint8Array | undefined;
  for (;;) {
    const r = await timed.next();
    if (r.done) throw new BaseSnapshotError("truncated");
    const c = Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength);
    const need = HEADER_BYTES - headBytes;
    if (c.length >= need) {
      head.push(c.subarray(0, need));
      headBytes += need;
      if (c.length > need) rest = c.subarray(need);
      break;
    }
    head.push(c);
    headBytes += c.length;
  }
  const header = parseHeader(Buffer.concat(head, HEADER_BYTES), expect);
  const hash = createHash("sha256");
  let compressed = 0;
  const tapped = async function* () {
    if (rest) {
      hash.update(rest);
      compressed += rest.length;
      yield rest;
    }
    // `next()` by hand, not for-await: when the decompressor fails, the pipeline ends this generator, and for-await
    // would then close the source the error path still drains.
    for (;;) {
      const r = await timed.next();
      if (r.done) return;
      const c = r.value;
      hash.update(c);
      compressed += c.byteLength;
      if (compressed > header.compressedBytes) throw new BaseSnapshotError("truncated", "longer than its header says");
      yield c;
    }
  };
  // Framing state: 0 magic, 1 piece length (0 ends the payload), 2 piece bytes, 3 body length, 4 bodies,
  // 5 end magic, 6 done. The pieces are copied one after another into one payload buffer of the header's size.
  let state = 0;
  let small: Buffer = Buffer.alloc(0);
  let payload: Buffer | undefined;
  let payloadAt = 0;
  let pieceLeft = 0;
  let pieces = 0;
  let bodiesLeft = 0;
  const takeSmall = (c: Buffer, n: number): [Buffer | undefined, Buffer] => {
    const need = n - small.length;
    if (c.length < need) {
      small = Buffer.concat([small, c]);
      return [undefined, Buffer.alloc(0)];
    }
    const out = Buffer.concat([small, c.subarray(0, need)]);
    small = Buffer.alloc(0);
    return [out, c.subarray(need)];
  };
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      try {
        let c = chunk;
        while (c.length > 0) {
          if (state === 0) {
            const [got, left] = takeSmall(c, 8);
            c = left;
            if (!got) break;
            if (!got.equals(BODY_MAGIC)) throw new BaseSnapshotError("bad-body");
            // Its own ArrayBuffer (never the shared pool), released once the payload is deserialized.
            payload = Buffer.allocUnsafeSlow(header.payloadBytes);
            state = 1;
          } else if (state === 1) {
            const [got, left] = takeSmall(c, 8);
            c = left;
            if (!got) break;
            const n = Number(got.readBigUInt64LE(0));
            if (n === 0) {
              if (payloadAt !== header.payloadBytes || pieces !== header.pieces) throw new BaseSnapshotError("size-mismatch");
              state = 3;
            } else {
              if (payloadAt + n > header.payloadBytes) throw new BaseSnapshotError("size-mismatch");
              pieces++;
              pieceLeft = n;
              state = 2;
            }
          } else if (state === 2) {
            const n = Math.min(c.length, pieceLeft);
            c.copy(payload!, payloadAt, 0, n);
            payloadAt += n;
            pieceLeft -= n;
            c = c.subarray(n);
            if (pieceLeft === 0) state = 1;
          } else if (state === 3) {
            const [got, left] = takeSmall(c, 8);
            c = left;
            if (!got) break;
            bodiesLeft = Number(got.readBigUInt64LE(0));
            if (bodiesLeft !== header.spoolBytes) throw new BaseSnapshotError("size-mismatch");
            state = bodiesLeft === 0 ? 5 : 4;
          } else if (state === 4) {
            const n = Math.min(c.length, bodiesLeft);
            spool.appendRaw(c.subarray(0, n));
            bodiesLeft -= n;
            c = c.subarray(n);
            if (bodiesLeft === 0) state = 5;
          } else if (state === 5) {
            const [got, left] = takeSmall(c, 8);
            c = left;
            if (!got) break;
            if (!got.equals(END_MAGIC)) throw new BaseSnapshotError("bad-body");
            state = 6;
          } else {
            throw new BaseSnapshotError("trailing-bytes");
          }
        }
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
  });
  // The sink's write closure captures `payload`, and the finished pipeline keeps the sink reachable until the event loop
  // turns. Callers drop the payload and collect garbage without yielding, so every exit below must clear this reference
  // itself; otherwise the 2+ GB buffer outlives the restore (and, in shadow, the whole build that follows).
  try {
    return await finishDecode();
  } finally {
    payload = undefined;
    small = Buffer.alloc(0);
  }

  async function finishDecode(): Promise<DecodedBody> {
    try {
      await pipeline(Readable.from(tapped()), decompressor(header.codec), sink);
    } catch (e) {
      if (e instanceof BaseSnapshotError && e.reason === "timeout") throw e;
      // A corrupt body usually stops the decompressor or the framing first. Hash the rest (still under the deadline)
      // so the log says whether the stored bytes were damaged or the writer produced a bad body.
      try {
        for await (const c of timed) {
          hash.update(c);
          compressed += c.byteLength;
        }
      } catch (drain) {
        if (drain instanceof BaseSnapshotError) throw drain;
      }
      if (compressed !== header.compressedBytes) throw new BaseSnapshotError("truncated");
      if (hash.digest("hex") !== header.compressedSha256) throw new BaseSnapshotError("sha256-mismatch");
      if (e instanceof BaseSnapshotError) throw e;
      throw new BaseSnapshotError("decode-failed", snapshotFailureReason(e));
    }
    if (compressed !== header.compressedBytes) throw new BaseSnapshotError("truncated");
    if (hash.digest("hex") !== header.compressedSha256) throw new BaseSnapshotError("sha256-mismatch");
    if (state !== 6 || !payload) throw new BaseSnapshotError("truncated");
    spool.flush();
    return { header, payload, downloadMs: now() - t0 };
  }
}

export interface RestoredGraph {
  readonly snapshot: RepoSnapshot;
  readonly baseIndex: BaseValidationIndex;
  /** The record table, ready for `LeanRecordCache.adopt` with the same spool. */
  readonly table: Omit<LeanRecordTable, "spool">;
  readonly deserializeMs: number;
  readonly fixupMs: number;
}

/** A copy of `v` in its own ArrayBuffer, of the same type. */
function copyView(v: ArrayBufferView): ArrayBufferView {
  if (Buffer.isBuffer(v)) {
    const out = Buffer.allocUnsafeSlow(v.length);
    v.copy(out);
    return out;
  }
  if (v instanceof DataView) return new DataView(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  const Ctor = (v as unknown as { constructor: new (src: ArrayBufferView) => ArrayBufferView }).constructor;
  return new Ctor(v);
}

/**
 * Node's DefaultDeserializer returns every aligned typed array (and Buffer) as a view into the buffer it reads
 * (lib/v8.js `_readHostObject`), so one restored `Int32Array` would keep the whole 2.3 GB payload alive for as long as
 * the warm base lives (measured on real data: one of the five `SimilarTexts.seenStamp` arrays pinned 2.96 GB of
 * array buffers). This one copies every view that points into the payload.
 */
export class CopyingDeserializer extends v8.DefaultDeserializer {
  private readonly source: ArrayBufferLike;

  constructor(buffer: Buffer) {
    super(buffer);
    this.source = buffer.buffer;
  }

  _readHostObject(): unknown {
    const v = (v8.DefaultDeserializer.prototype as unknown as { _readHostObject(this: v8.DefaultDeserializer): unknown })._readHostObject.call(this);
    return ArrayBuffer.isView(v) && v.buffer === this.source ? copyView(v) : v;
  }
}

/**
 * Deserializes a verified payload (no fix-ups yet). One deserializer reads all pieces: the batches create every object
 * (and are dropped), the last value is the payload, whose references point back at them. Nothing returned refers to
 * `payloadBuf`, and the deserializer is gone when this returns.
 */
export function deserializePayload(payloadBuf: Buffer, batches: number): SnapshotPayload {
  const des = new CopyingDeserializer(payloadBuf);
  des.readHeader();
  for (let i = 0; i < batches; i++) des.readValue();
  return des.readValue() as SnapshotPayload;
}

/**
 * Deserializes a verified payload and puts back what v8 does not keep: registered prototypes and null prototypes,
 * the new checkout root in every string that held the old one, record bodies (getters on `spool`) and frozen state.
 * Throws on anything unexpected; the caller then drops the whole result.
 */
export function restoreGraph(payloadBuf: Buffer, batches: number, newRoot: string, spool: TextSpool, o: { classes?: ReadonlyMap<string, object>; now?: () => number } = {}): RestoredGraph {
  const now = o.now ?? (() => performance.now());
  const t0 = now();
  const p = deserializePayload(payloadBuf, batches);
  return fixUpPayload(p, newRoot, spool, { ...o, deserializeMs: now() - t0 });
}

/**
 * The fix-ups of `restoreGraph` on an already deserialized payload; `restore` runs them after it let go of the
 * serialized bytes.
 */
export function fixUpPayload(p: SnapshotPayload, newRoot: string, spool: TextSpool, o: { classes?: ReadonlyMap<string, object>; now?: () => number; deserializeMs: number }): RestoredGraph {
  const now = o.now ?? (() => performance.now());
  const classes = o.classes ?? SNAPSHOT_CLASSES;
  const t1 = now();
  if (!p || typeof p !== "object" || p.format !== BASE_SNAPSHOT_FORMAT || typeof p.root !== "string" || !p.snapshot || !p.baseIndex || !p.table
    || !Array.isArray(p.protos) || !Array.isArray(p.frozen) || !Array.isArray(p.rootRefs) || !Array.isArray(p.hidden)) {
    throw new BaseSnapshotError("bad-payload");
  }
  for (const [name, list] of p.protos) {
    const proto = name === NULL_PROTO ? null : classes.get(name);
    if (proto === undefined) throw new BaseSnapshotError("unknown-class", name);
    for (const obj of list) Object.setPrototypeOf(obj, proto);
  }
  for (const [obj, name, value, flags] of p.hidden) {
    Object.defineProperty(obj, name, { value, enumerable: false, writable: (flags & 1) !== 0, configurable: (flags & 2) !== 0 });
  }
  const oldRoot = p.root;
  const rewrite = (s: unknown): string => {
    if (typeof s !== "string" || !s.includes(oldRoot)) throw new BaseSnapshotError("bad-root-ref");
    return s.split(oldRoot).join(newRoot);
  };
  for (const [container, key] of p.rootRefs) {
    if (container instanceof Map) container.set(key, rewrite(container.get(key)));
    else (container as Record<string | number, unknown>)[key as string] = rewrite((container as Record<string | number, unknown>)[key as string]);
  }
  const t = p.table;
  const n = t.paths.length;
  if (t.digests.length !== n || t.recs.length !== n || t.errors.length !== n || t.at.length !== n || t.length.length !== n) throw new BaseSnapshotError("bad-payload");
  const at = Array.from(t.at);
  const length = Array.from(t.length);
  for (let i = 0; i < n; i++) {
    const rec = t.recs[i];
    if (rec) {
      if (at[i]! + length[i]! > spool.bytes) throw new BaseSnapshotError("bad-payload", "body-range");
      reattachSpooledRecord(rec as unknown as Record<string, unknown>, spool, at[i]!, length[i]!);
    }
  }
  for (const obj of p.frozen) Object.freeze(obj);
  const t2 = now();
  return {
    snapshot: p.snapshot,
    baseIndex: p.baseIndex,
    table: { paths: t.paths, digests: t.digests, recs: t.recs, errors: t.errors, at, length },
    deserializeMs: o.deserializeMs,
    fixupMs: t2 - t1,
  };
}

/** Digest of a restored graph, comparable with the writer's (`SnapshotHeader.digest`). */
export function restoredDigest(g: Pick<RestoredGraph, "snapshot" | "baseIndex" | "table">): { digest: string; objects: number } {
  const s = surveyGraph(digestRoots(g.snapshot, g.baseIndex, g.table), { root: g.snapshot.root, digest: true, collect: false });
  return { digest: s.digest!, objects: s.objects };
}

// ---------------------------------------------------------------- stores

/** Where snapshots live: the base-archives bucket in production, a directory in tests and the local harness. */
export interface BaseSnapshotStore {
  exists(key: string): Promise<boolean>;
  /** The stored object, or undefined when there is none. */
  get(key: string): Promise<AsyncIterable<Uint8Array> | undefined>;
  /**
   * Stores `file` under `key` unless something is there already (never replaced). With `timeoutMs`, an upload still
   * running then is cut off (its body stream is destroyed) and this rejects with BaseSnapshotError("timeout").
   */
  putFile(key: string, file: string, o?: { timeoutMs?: number }): Promise<"stored" | "present">;
  /** True for the one caller that claimed `key` in the window (default WRITE_CLAIM_WINDOW_MS) holding `now`. */
  claim(key: string, now: number, windowMs?: number): Promise<boolean>;
}

type SnapshotS3 = Pick<S3ObjectStoreEffect, "getStreamEffect" | "headEffect" | "putIfAbsentEffect">;

/**
 * The marker a claim on `key` creates for the window holding `now` (`<key>.claim-<window number>`). The window number is
 * the wall clock divided by the window, so the default 10-minute window keeps the names it always had.
 */
export function claimMarkerKey(key: string, now: number, windowMs = WRITE_CLAIM_WINDOW_MS): string {
  return `${key}.claim-${Math.floor(now / windowMs)}`;
}

/** Snapshots in S3. Every put carries If-None-Match: * (the bucket refuses any other), as for the shared archives. */
export function s3BaseSnapshotStore(store: SnapshotS3, bucket: string): BaseSnapshotStore {
  return {
    exists: (key) => Effect.runPromise(store.headEffect(bucket, key).pipe(Effect.map((h) => h !== undefined))),
    get: (key) => Effect.runPromise(store.getStreamEffect(bucket, key).pipe(Effect.map((o) => o?.body as AsyncIterable<Uint8Array> | undefined))),
    putFile: (key, file, o = {}) => {
      let upload: ReturnType<typeof createReadStream> | undefined;
      const put = Effect.runPromise(
        Effect.gen(function* () {
          const contentLength = yield* Effect.try({ try: () => statSync(file).size, catch: (e) => e });
          return yield* Effect.acquireUseRelease(
            Effect.sync(() => (upload = createReadStream(file, { highWaterMark: 1 << 20 }))),
            (body) => store.putIfAbsentEffect(bucket, key, body, { contentType: "application/octet-stream", contentLength }),
            (body) => Effect.sync(() => body.destroy()),
          );
        }).pipe(Effect.map((stored) => (stored ? ("stored" as const) : ("present" as const)))),
      );
      const timeoutMs = o.timeoutMs;
      if (timeoutMs === undefined) return put;
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        put,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Destroying the body fails the SDK's request instead of leaving the upload running.
            upload?.destroy(new BaseSnapshotError("timeout", "upload"));
            reject(new BaseSnapshotError("timeout", "upload"));
          }, Math.max(0, timeoutMs));
        }),
      ]).finally(() => {
        clearTimeout(timer);
        void put.catch(() => undefined);
      });
    },
    claim: (key, now, windowMs) =>
      Effect.runPromise(store.putIfAbsentEffect(bucket, claimMarkerKey(key, now, windowMs), "", { contentType: "text/plain", contentLength: 0 })),
  };
}

/** Snapshots in a local directory, with the same never-replace rule (a hard link fails if the name exists). */
export function localDirBaseSnapshotStore(dir: string): BaseSnapshotStore {
  const path = (key: string) => {
    if (!key.startsWith(BASE_SNAPSHOT_PREFIX) || key.split("/").includes("..")) throw new Error("base snapshot: bad key");
    return join(dir, key);
  };
  const linkOnce = (from: string, to: string): boolean => {
    mkdirSync(dirname(to), { recursive: true });
    try {
      linkSync(from, to);
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === "EEXIST") return false;
      throw e;
    }
  };
  return {
    exists: async (key) => existsSync(path(key)),
    get: async (key) => (existsSync(path(key)) ? createReadStream(path(key), { highWaterMark: 1 << 20 }) : undefined),
    putFile: async (key, file) => (linkOnce(file, path(key)) ? "stored" : "present"),
    claim: async (key, now, windowMs) => {
      const marker = path(claimMarkerKey(key, now, windowMs));
      mkdirSync(dirname(marker), { recursive: true });
      try {
        closeSync(openSync(marker, "wx"));
        return true;
      } catch (e) {
        if ((e as { code?: string }).code === "EEXIST") return false;
        throw e;
      }
    },
  };
}

// ---------------------------------------------------------------- service

export interface BaseSnapshotDeps {
  readonly random?: () => number;
  /** Monotonic ms. */
  readonly now?: () => number;
  /** Wall-clock ms (claim windows, `writtenAt`). */
  readonly wallClock?: () => number;
  readonly rssBytes?: () => number;
  /** Directory for the temporary file a write streams to S3 from. */
  readonly tmpDir?: string;
  readonly classes?: ReadonlyMap<string, object>;
  readonly chunkBytes?: number;
  readonly pieceObjects?: number;
  /** Largest payload a write produces (tests; default MAX_PAYLOAD_BYTES). */
  readonly maxPayloadBytes?: number;
}

export interface BaseForSnapshot {
  readonly sha: string;
  readonly snapshot: RepoSnapshot;
  readonly baseIndex: BaseValidationIndex;
}

/** A restored base, ready to become the warm entry (enforce) or to be dropped (shadow). */
export interface RestoredBase extends RestoredGraph {
  readonly spool: TextSpool;
  readonly header: SnapshotHeader;
}

/** Fields of a `hygiene.base-snapshot` line: numbers and short tokens only, never record contents. */
type LogFields = Record<string, string | number | boolean | undefined>;

/**
 * One hygiene instance's view of the stored snapshots: key, restore, shadow check and write, each logging one
 * `hygiene.base-snapshot` line. Nothing here ever throws to the caller except `restore`, whose caller falls back.
 */
export class BaseSnapshots {
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly wallClock: () => number;
  private readonly rssBytes: () => number;

  constructor(
    readonly settings: BaseSnapshotSettings,
    private readonly store: BaseSnapshotStore,
    readonly codeHash: string,
    private readonly log: Logger,
    private readonly deps: BaseSnapshotDeps = {},
  ) {
    if (!CODE_HASH.test(codeHash)) throw new Error("base snapshot: bad code hash");
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? (() => performance.now());
    this.wallClock = deps.wallClock ?? (() => Effect.runSync(Clock.currentTimeMillis));
    this.rssBytes = deps.rssBytes ?? (() => process.memoryUsage.rss());
  }

  get mode(): BaseSnapshotMode {
    return this.settings.mode;
  }

  /** Monotonic time the current invocation times out at; unknown (no limit) until `startInvocation`. */
  private invocationDeadline: number | undefined;

  /**
   * Called when an invocation starts, with the Lambda context's remaining time when there is one (else the function's
   * 900 s timeout from now): shadow restores and writes stop short of it instead of timing the invocation out.
   */
  startInvocation(remainingMs?: number): void {
    const ms = typeof remainingMs === "number" && Number.isFinite(remainingMs) && remainingMs > 0 ? remainingMs : DEFAULT_INVOCATION_TIMEOUT_MS;
    this.invocationDeadline = this.now() + ms;
  }

  /** Milliseconds left in the current invocation (Infinity when unknown). */
  remainingMs(): number {
    return this.invocationDeadline === undefined ? Number.POSITIVE_INFINITY : this.invocationDeadline - this.now();
  }

  keyParts(sha: string, linkTypesKey: string, followUpPolicyKey: string): BaseSnapshotKeyParts {
    return { sha, codeHash: this.codeHash, policyKeysHash: policyKeysHash(linkTypesKey, followUpPolicyKey) };
  }

  rssMb(): number {
    return Math.round(this.rssBytes() / 2 ** 20);
  }

  /** Where the RSS is (MB), for the write's lines: the writer's limits are tuned from these. */
  private memoryFields(): LogFields {
    try {
      const m = process.memoryUsage();
      const mb = (n: number) => Math.round(n / 2 ** 20);
      return { heap_used_mb: mb(m.heapUsed), heap_total_mb: mb(m.heapTotal), external_mb: mb(m.external), array_buffers_mb: mb(m.arrayBuffers) };
    } catch {
      return {};
    }
  }

  /** One `hygiene.base-snapshot` line. A logging failure never changes the run. */
  emit(action: "write" | "restore" | "shadow" | "skip", outcome: string, fields: LogFields = {}): void {
    try {
      this.log.info("hygiene.base-snapshot", { mode: this.settings.mode, action, outcome, rss_mb: this.rssMb(), ...fields });
    } catch {
      // Diagnostics only.
    }
  }

  /** Whether this cold or reloading run restores in shadow. */
  sampleShadow(): boolean {
    return this.settings.mode === "shadow" && this.settings.shadowSample > 0 && this.random() < this.settings.shadowSample;
  }

  /** Whether a snapshot is stored for `parts`; false (logged) when the store cannot say within EXISTS_TIMEOUT_MS. */
  async exists(parts: BaseSnapshotKeyParts): Promise<boolean> {
    try {
      return await this.existsKey(baseSnapshotKey(parts));
    } catch (e) {
      this.emit("skip", "error", { reason: `exists:${snapshotFailureReason(e)}`, base_sha: parts.sha });
      return false;
    }
  }

  /** Whether anything is stored under `key`; rejects when the store cannot say within EXISTS_TIMEOUT_MS. */
  private async existsKey(key: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.store.exists(key),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BaseSnapshotError("timeout", "exists")), EXISTS_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Downloads, verifies and restores the snapshot for `parts` with `newRoot` as checkout root and the bodies in a new
   * spool of `records`. Returns undefined when there is none. Throws BaseSnapshotError on anything else; the spool is
   * closed then and nothing of the restore stays reachable.
   */
  async restore(parts: BaseSnapshotKeyParts, newRoot: string, records: LeanRecordCache): Promise<{ restored: RestoredBase; bytes: number; downloadMs: number } | undefined> {
    const key = baseSnapshotKey(parts);
    const deadline = this.now() + Math.min(this.settings.restoreTimeoutMs, Math.max(0, this.remainingMs() - DEADLINE_RESERVE_MS));
    const pending = this.store.get(key);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let source: AsyncIterable<Uint8Array> | undefined;
    try {
      source = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BaseSnapshotError("timeout")), Math.max(0, deadline - this.now()));
        }),
      ]);
    } catch (e) {
      // A late answer is closed instead of left open.
      void pending.then((s) => closeSource(s), () => undefined);
      throw e;
    } finally {
      clearTimeout(timer);
    }
    if (!source) return undefined;
    const spool = records.newSpool();
    try {
      const body = await decodeSnapshotBody(source, parts, spool, { deadline, now: this.now });
      const t0 = this.now();
      const p = deserializePayload(body.payload!, body.header.batches);
      // Nothing restored points into the serialized bytes (CopyingDeserializer): let them go before the fix-ups.
      body.payload = undefined;
      const graph = fixUpPayload(p, newRoot, spool, { classes: this.deps.classes, now: this.now, deserializeMs: this.now() - t0 });
      if (graph.snapshot.root !== newRoot || graph.table.paths.length !== body.header.records) throw new BaseSnapshotError("bad-payload");
      if (policyKeysHash(graph.baseIndex.linkTypesKey, graph.baseIndex.followUpPolicyKey) !== parts.policyKeysHash) throw new BaseSnapshotError("policy-mismatch");
      return { restored: { ...graph, spool, header: body.header }, bytes: HEADER_BYTES + body.header.compressedBytes, downloadMs: body.downloadMs };
    } catch (e) {
      spool.close();
      throw e;
    }
  }

  /**
   * Shadow check: restore, digest and compare with the writer's digest, log, and let go of everything before
   * returning. The caller collects garbage before it builds, so a restored graph and a built one never coexist.
   */
  async shadow(parts: BaseSnapshotKeyParts, newRoot: string, records: LeanRecordCache): Promise<void> {
    const t0 = this.now();
    // The build still has to run after the shadow check, inside the same 900 s.
    const left = this.remainingMs();
    if (left < SHADOW_MIN_REMAINING_MS) {
      this.emit("skip", "skipped", { reason: "shadow-time", remaining_ms: Math.round(left), base_sha: parts.sha });
      return;
    }
    let r: Awaited<ReturnType<BaseSnapshots["restore"]>>;
    try {
      r = await this.restore(parts, newRoot, records);
    } catch (e) {
      this.emit("shadow", "error", { reason: snapshotFailureReason(e), ms: Math.round(this.now() - t0), base_sha: parts.sha });
      return;
    }
    if (!r) {
      this.emit("shadow", "miss", { reason: "not-found", ms: Math.round(this.now() - t0), base_sha: parts.sha });
      return;
    }
    const restoreMs = this.now() - t0;
    const rssMb = this.rssMb();
    const fields: LogFields = {
      base_sha: parts.sha,
      bytes: r.bytes,
      restore_ms: Math.round(restoreMs),
      download_ms: Math.round(r.downloadMs),
      deserialize_ms: Math.round(r.restored.deserializeMs),
      fixup_ms: Math.round(r.restored.fixupMs),
      records: r.restored.table.paths.length,
    };
    try {
      if (this.remainingMs() < SHADOW_DIGEST_MIN_REMAINING_MS) {
        this.emit("shadow", "restored", { ...fields, reason: "digest-no-time", ms: Math.round(this.now() - t0), rss_mb: rssMb });
      } else if (this.settings.digestSample > 0 && this.random() < this.settings.digestSample) {
        const t1 = this.now();
        const d = restoredDigest(r.restored);
        const match = d.digest === r.restored.header.digest && d.objects === r.restored.header.objects;
        this.emit("shadow", match ? "match" : "mismatch", { ...fields, match, digest_ms: Math.round(this.now() - t1), objects: d.objects, ms: Math.round(this.now() - t0), rss_mb: rssMb });
      } else {
        this.emit("shadow", "restored", { ...fields, reason: "digest-not-sampled", ms: Math.round(this.now() - t0), rss_mb: rssMb });
      }
    } catch (e) {
      this.emit("shadow", "error", { ...fields, reason: `digest:${snapshotFailureReason(e)}`, ms: Math.round(this.now() - t0) });
    } finally {
      r.restored.spool.close();
      r = undefined;
    }
  }

  /**
   * Writes the snapshot of a freshly built base, unless one is stored or claimed, the process is too close to its
   * memory limit or the invocation to its timeout. Never throws.
   */
  /**
   * A PR run that built `parts`' base asks a dedicated writer to store it (`send`, an async invoke of this function)
   * instead of writing itself: after a PR run, the process is too full and too late for a write. At most one request
   * per snapshot per WRITER_REQUEST_WINDOW_MS (a `.request` claim beside the key, honoured for its window and the next);
   * none when the snapshot is stored already. Never
   * throws: every outcome is one `hygiene.base-snapshot` line.
   */
  async requestWrite(parts: BaseSnapshotKeyParts, send: () => Promise<void>): Promise<"requested" | "skipped" | "error"> {
    const t0 = this.now();
    const skip = (reason: string) => {
      this.emit("skip", "skipped", { reason, base_sha: parts.sha, ms: Math.round(this.now() - t0) });
      return "skipped" as const;
    };
    if (!this.settings.write) return skip("write-off");
    if (await this.exists(parts)) return skip("present");
    try {
      // A request holds others back for its window and the next one: a writer takes longer than what is left of a
      // window that is nearly over.
      const request = `${baseSnapshotKey(parts)}.request`;
      const now = this.wallClock();
      if (await this.existsKey(claimMarkerKey(request, now - WRITER_REQUEST_WINDOW_MS, WRITER_REQUEST_WINDOW_MS))) return skip("requested");
      if (!(await this.store.claim(request, now, WRITER_REQUEST_WINDOW_MS))) return skip("requested");
      await send();
      this.emit("write", "requested", { base_sha: parts.sha, ms: Math.round(this.now() - t0) });
      return "requested";
    } catch (e) {
      this.emit("write", "error", { reason: `request:${snapshotFailureReason(e)}`, base_sha: parts.sha, ms: Math.round(this.now() - t0) });
      return "error";
    }
  }

  async write(
    base: BaseForSnapshot,
    table: LeanRecordTable,
    ctx: { writer: string; elapsedMs: number; collectGarbage?: () => boolean; limits?: WriteLimits },
  ): Promise<"stored" | "present" | "skipped" | "error"> {
    const t0 = this.now();
    const parts = this.keyParts(base.sha, base.baseIndex.linkTypesKey, base.baseIndex.followUpPolicyKey);
    const skip = (reason: string, extra: LogFields = {}) => {
      this.emit("skip", "skipped", { reason, base_sha: base.sha, ms: Math.round(this.now() - t0), ...extra });
      return "skipped" as const;
    };
    const maxRssMb = ctx.limits?.maxRssMb ?? this.settings.writeMaxRssMb;
    const maxElapsedMs = ctx.limits?.maxElapsedMs ?? this.settings.writeMaxElapsedMs;
    if (!this.settings.write) return skip("write-off");
    if (ctx.elapsedMs > maxElapsedMs) return skip("elapsed", { elapsed_ms: Math.round(ctx.elapsedMs) });
    // Hard stop well before the invocation's timeout: a timed-out invocation loses the warm instance and goes to
    // the async-failure DLQ, although its gate result is already posted.
    const writeDeadline = this.now() + Math.max(0, this.remainingMs() - DEADLINE_RESERVE_MS);
    if (writeDeadline <= this.now()) return skip("deadline");
    const pastDeadline = () => {
      if (this.now() > writeDeadline) throw new BaseSnapshotError("deadline");
    };
    const abortRssMb = ctx.limits?.abortRssMb ?? maxRssMb + WRITE_RSS_HEADROOM_MB;
    let file: string | undefined;
    let dir: string | undefined;
    try {
      const key = baseSnapshotKey(parts);
      if (await this.store.exists(key)) return skip("present");
      ctx.collectGarbage?.();
      const rssMb = this.rssMb();
      if (rssMb > maxRssMb) return skip("rss", { limit_mb: maxRssMb, ...this.memoryFields() });
      if (!(await this.store.claim(key, this.wallClock()))) return skip("claimed");
      const codec = pickCodec(this.settings.codec);
      // The encoded graph holds no big buffer: its payload pieces are produced (and dropped) while they are compressed.
      const encoded: EncodedGraph = encodeGraph({
        sha: base.sha,
        snapshot: base.snapshot,
        baseIndex: base.baseIndex,
        table,
        classes: this.deps.classes,
        beforeSerialize: ctx.collectGarbage,
        pieceObjects: this.deps.pieceObjects,
        maxPayloadBytes: this.deps.maxPayloadBytes,
        beforePiece: () => {
          pastDeadline();
          if (this.rssMb() > abortRssMb) throw new BaseSnapshotError("rss-during", `over:${abortRssMb}`);
        },
      }, this.now);
      pastDeadline();
      const rssAfterWalk = this.rssMb();
      dir = mkdtempSync(join(this.deps.tmpDir ?? (process.env.TMPDIR || "/tmp"), "hygiene-snapshot-"));
      file = join(dir, "snapshot.bin");
      const t1 = this.now();
      const header = await writeSnapshotFile(file, bodyFrames(encoded, this.deps.chunkBytes), () => ({
        format: BASE_SNAPSHOT_FORMAT,
        ...parts,
        codec,
        payloadBytes: encoded.stats.payloadBytes,
        batches: encoded.stats.batches,
        pieces: encoded.stats.batches + 1,
        spoolBytes: encoded.spoolBytes,
        records: encoded.records,
        objects: encoded.objects,
        digest: encoded.digest,
        writer: ctx.writer.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 80),
        writtenAt: new Date(this.wallClock()).toISOString(),
      }), this.deps.chunkBytes, pastDeadline);
      const streamMs = this.now() - t1;
      const stats = {
        walk_ms: Math.round(encoded.walkMs),
        serialize_ms: Math.round(encoded.stats.serializeMs),
        compress_ms: Math.round(streamMs - encoded.stats.serializeMs),
        payload_bytes: encoded.stats.payloadBytes,
        pieces: encoded.stats.batches + 1,
        spool_bytes: encoded.spoolBytes,
        objects: encoded.objects,
        records: encoded.records,
        codec,
        rss_walked_mb: rssAfterWalk,
      };
      pastDeadline();
      const t2 = this.now();
      const outcome = await this.store.putFile(key, file, { timeoutMs: writeDeadline - t2 });
      this.emit("write", outcome, { base_sha: base.sha, bytes: HEADER_BYTES + header.compressedBytes, uncompressed_bytes: header.uncompressedBytes, upload_ms: Math.round(this.now() - t2), ms: Math.round(this.now() - t0), ...stats, ...this.memoryFields() });
      return outcome;
    } catch (e) {
      if (e instanceof BaseSnapshotError && e.reason === "unsupported-graph") {
        // The refusal names only a short kind (class name, `accessor`, ...), never record contents.
        return skip("unsupported-graph", { detail: e.message.replace(/^.*\(([^)]*)\)$/, "$1").slice(0, 80) });
      }
      if (e instanceof BaseSnapshotError && (e.reason === "deadline" || e.reason === "rss-during" || e.reason === "too-large" || (e.reason === "timeout" && e.message.includes("upload")))) {
        // Stopped on purpose. Before the upload nothing was stored; an upload cut off at the deadline may still have
        // completed on S3's side, which is harmless (a complete, verified object under its If-None-Match key).
        this.emit("write", "stopped", { reason: e.reason, base_sha: base.sha, ms: Math.round(this.now() - t0), rss_mb: this.rssMb(), ...this.memoryFields() });
        return "skipped";
      }
      this.emit("write", "error", { reason: snapshotFailureReason(e), base_sha: base.sha, ms: Math.round(this.now() - t0) });
      return "error";
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }
}
