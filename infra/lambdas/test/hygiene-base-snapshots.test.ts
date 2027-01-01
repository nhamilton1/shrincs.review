// Prebuilt base snapshots (hygiene/base-snapshots.ts): codec round trip on a realistic base, the graph checks, the
// stores' never-replace rule, BaseArchiveCache's shadow / enforce / write paths with every fallback, and the dedicated
// writer a PR run requests instead of writing itself.
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createReadStream } from "node:fs";
import * as v8 from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "vitest";
import type { Issue } from "../../../checker/src/issues.ts";
import { FrontMatterError } from "../../../checker/src/frontmatter.ts";
import { SimilarTexts, followUpPolicyKeyFor } from "../../../checker/src/follow-ups.ts";
import { LeanRecordCache, TextSpool, reattachSpooledRecord, withBodyReadsSuppressed } from "../../../checker/src/lean-records.ts";
import { linkTypesKey } from "../../../checker/src/base-validation-index.ts";
import { loadGovernance, loadRepo } from "../../../checker/src/loader.ts";
import { loadPolicy, type Policy } from "../../../checker/src/policy.ts";
import { validateContent } from "../../../checker/src/validate.ts";
import {
  BaseArchiveCache,
  HeadTrees,
  StepTimes,
  TreeValidation,
  keepTreeIssues,
  validateMergeTreeEffect,
  type BaseArchiveView,
  type TrustedConfig,
} from "../hygiene/adapters.ts";
import { advanceBaseCheckoutEffect } from "../hygiene/base-archive-advance.ts";
import { ArchiveCheckout } from "../hygiene/archive-checkout.ts";
import {
  BASE_SNAPSHOT_FORMAT,
  BASE_SNAPSHOT_WRITE_KIND,
  BaseSnapshots,
  CopyingDeserializer,
  DEFAULT_BASE_SNAPSHOT_SETTINGS,
  HEADER_BYTES,
  MAX_PAYLOAD_BYTES,
  ObjectIds,
  SHADOW_MIN_REMAINING_MS,
  SNAPSHOT_CLASSES,
  baseSnapshotKey,
  baseSnapshotSettingsFromEnv,
  bodyFrames,
  chunkRanges,
  compactBodies,
  decodeSnapshotBody,
  deserializePayload,
  encodeGraph,
  encodeHeader,
  isBaseSnapshotWriteRequest,
  localDirBaseSnapshotStore,
  parseBaseSnapshotWriteRequest,
  parseHeader,
  policyKeysHash,
  resolveCodeHash,
  restoreGraph,
  restoredDigest,
  s3BaseSnapshotStore,
  singlePiece,
  surveyGraph,
  writeAllChunked,
  writeSnapshotFile,
  WALK_CHECK_EVERY,
  WRITE_CLAIM_WINDOW_MS,
  WRITER_LIMITS,
  WRITER_REQUEST_WINDOW_MS,
  claimMarkerKey,
  type BaseSnapshotKeyParts,
  type BaseSnapshotSettings,
  type BaseSnapshotStore,
  type SnapshotHeader,
} from "../hygiene/base-snapshots.ts";
import type { GitHubClient } from "../lib/github.ts";
import { makeHygieneHandler } from "../hygiene/main.ts";
import { makeLogger } from "../lib/env.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const FIXTURE = join(ROOT, "tests", "fixtures", "content");
const REPO = "shrincsnet/shrincs.review";
const DATE = "2026-12-20";
const sha = (c: string) => c.repeat(40);
const BASE1 = sha("1");
const BASE2 = sha("2");
const MERGE1 = sha("a");
const MERGE2 = sha("b");
const HEAD1 = sha("4");
const HEAD2 = sha("5");
const CODE = "test-build-1";

const scratchDirs: string[] = [];
function makeScratch(prefix = "hygiene-snap-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (scratchDirs.length) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

function walkFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walkFiles(p) : [p];
  });
}

function fixtureFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const abs of walkFiles(FIXTURE)) out[relative(FIXTURE, abs).replaceAll("\\", "/")] = readFileSync(abs, "utf8");
  return out;
}

const findingTemplate = readFileSync(join(FIXTURE, "findings", "FND-000002", "finding.md"), "utf8");
function findingRecord(id: string, title = `Unique finding ${id}`): string {
  return findingTemplate
    .replace("id: FND-000002", `id: ${id}`)
    .replace("title: Two readings of the length check disagree", `title: ${JSON.stringify(title)}`)
    .replace("lease: LSE-000002", `lease: LSE-${id.slice(4)}`);
}

const WITNESS = JSON.stringify({ schema: "shrincs-witness/1", kind: "python", entry: "demo.py", pins: ["PIN-R0-bip"], expected_exit: 0, timeout_sec: 10 });

/**
 * The fixture content repository plus what a real base holds that the fixture lacks: a finding with a witness
 * manifest (a non-enumerable property on its bundle) and a record that does not parse (a cached parse error).
 */
function realisticBase(): Record<string, string> {
  return {
    ...fixtureFiles(),
    "findings/FND-000030/finding.md": findingRecord("FND-000030"),
    "findings/FND-000030/evidence/demo.py": "print('ok')\n",
    "findings/FND-000030/evidence/witness.json": WITNESS,
    "tasks/TASK-000099.md": "not a task record\n",
  };
}

function makeTarGz(files: Record<string, string>): ReadableStream<Uint8Array> {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const header = Buffer.alloc(512);
    header.write(`repo/${name}`, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  const gz = gzipSync(Buffer.concat(blocks));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(gz));
      controller.close();
    },
  });
}

let policyCache: Policy | undefined;
let trustedCache: TrustedConfig | undefined;
function trusted(): TrustedConfig {
  policyCache ??= loadPolicy(ROOT);
  trustedCache ??= { sha: sha("f"), policy: policyCache, governance: loadGovernance(ROOT) };
  return trustedCache;
}

type Entry = { mode: number; object: { byteSize: number; isBinary: boolean; isTruncated: boolean; text: string | null } } | null;

/** A GitHub fake for whole gate runs: test merges, tarballs per commit, GraphQL reads of the merge trees. */
function fakeGitHub(trees: Record<string, Record<string, string>>) {
  const merges = new Map<number, { mergeSha: string; headSha: string; baseSha: string }>();
  const downloads: string[] = [];
  const gh = {
    repo: REPO,
    async getPr(number: number) {
      const m = merges.get(number)!;
      return {
        number, state: "open", title: "t", body: "", changed_files: 1, user: { id: 42, login: "alice" },
        head: { sha: m.headSha, ref: "t/TASK-000001/5/FND-000005", repo: { full_name: REPO } },
        base: { sha: m.baseSha, ref: "main" }, labels: [], mergeable: true, merge_commit_sha: m.mergeSha,
      };
    },
    async getCommitParents(mergeSha: string) {
      const m = [...merges.values()].find((x) => x.mergeSha === mergeSha);
      return m ? [m.baseSha, m.headSha] : [];
    },
    async compareCommits() {
      return { status: "diverged", ahead_by: 1, behind_by: 1, total_commits: 2, commits: [], files: [] };
    },
    graphqlEffect(_q: string, variables: Record<string, unknown> = {}) {
      const tree = trees[String(variables.oid)];
      const object: Record<string, Entry> = {};
      for (let i = 0; typeof variables[`p${i}`] === "string"; i++) {
        const text = tree?.[variables[`p${i}`] as string];
        object[`f${i}`] = text === undefined ? null : { mode: 0o100644, object: { byteSize: Buffer.byteLength(text), isBinary: false, isTruncated: false, text } };
      }
      return Effect.succeed({ repository: { object } });
    },
    async downloadArchive(s: string) {
      downloads.push(s);
      const tree = trees[s];
      if (!tree) throw new Error(`unexpected archive download ${s}`);
      return { body: makeTarGz(tree) };
    },
  } as unknown as GitHubClient;
  return { gh, merges, downloads };
}

function referenceIssues(tree: Record<string, string>, t: TrustedConfig, paths: readonly string[]): Issue[] {
  const root = makeScratch("hygiene-snap-ref-");
  for (const [path, content] of Object.entries(tree)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const issues: Issue[] = [];
  const repo = loadRepo(root, issues);
  repo.governance = t.governance;
  issues.push(...validateContent(repo, t.policy, { submissionDate: DATE, now: new Date(`${DATE}T00:00:00Z`) }));
  return keepTreeIssues(issues, [...paths]);
}

/** Step times that also record, in `order`, every build step and note (to see what ran when). */
class OrderedTimes extends StepTimes {
  constructor(readonly order: string[]) {
    super(() => 0);
  }
  override timeSync<T>(step: string, fn: () => T): T {
    if (step === "base_snapshot" || step === "base_index") this.order.push(`build:${step}`);
    return super.timeSync(step, fn);
  }
}

function settings(o: Partial<BaseSnapshotSettings> = {}): BaseSnapshotSettings {
  return { ...DEFAULT_BASE_SNAPSHOT_SETTINGS, writeMaxRssMb: 1_000_000, ...o };
}

function capture() {
  const lines: Record<string, unknown>[] = [];
  const log = makeLogger({ fn: "hygiene" }, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
  const snapshotLines = () => lines.filter((l) => l.msg === "hygiene.base-snapshot");
  return { log, lines, snapshotLines };
}

function snapshots(store: BaseSnapshotStore, o: Partial<BaseSnapshotSettings> = {}, log = capture().log, extra: { tmpDir?: string; chunkBytes?: number } = {}) {
  return new BaseSnapshots(settings(o), store, CODE, log, { random: () => 0, pieceObjects: 500, ...extra });
}

function partsFor(s: string): BaseSnapshotKeyParts {
  const p = trusted().policy;
  return { sha: s, codeHash: CODE, policyKeysHash: policyKeysHash(linkTypesKey(p), followUpPolicyKeyFor(p)) };
}

/** Loads `sha` as a full base into `memo` (a cold load: download, build or restore). */
async function loadBase(memo: TreeValidation & { scratch: string }, files: Record<string, Record<string, string>>, s: string, times?: StepTimes): Promise<{ view: BaseArchiveView; downloads: string[] }> {
  const { gh, downloads } = fakeGitHub(files);
  const trees = new HeadTrees(gh, memo.scratch, undefined, times);
  const view = await Effect.runPromise(memo.baseArchives.loadEffect(trees, s, undefined, { policy: trusted().policy, records: memo.records }));
  return { view, downloads };
}

/** A TreeValidation that also remembers its scratch directory. */
function newMemo(): TreeValidation & { scratch: string } {
  const scratch = makeScratch();
  return Object.assign(new TreeValidation(32, () => DATE, scratch), { scratch });
}

/** Builds BASE1 in a fresh instance and stores its snapshot in `storeDir`; returns the stored file. */
async function writeBase1(storeDir: string, files = realisticBase()): Promise<{ file: string; key: string; memo: TreeValidation & { scratch: string } }> {
  const memo = newMemo();
  memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true }, undefined, { tmpDir: memo.scratch }));
  await loadBase(memo, { [BASE1]: files }, BASE1);
  await memo.baseArchives.writePendingSnapshot({ writer: "d-1", elapsedMs: 0 });
  const key = baseSnapshotKey(partsFor(BASE1));
  return { file: join(storeDir, key), key, memo };
}

function allStrings(roots: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<object>();
  const stack = [...roots];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") out.push(v);
    else if (v && typeof v === "object" && !seen.has(v)) {
      seen.add(v);
      if (v instanceof Map) for (const [k, x] of v) stack.push(k, x);
      else if (v instanceof Set) for (const x of v) stack.push(x);
      else if (!ArrayBuffer.isView(v)) for (const k of Object.getOwnPropertyNames(v)) {
        const d = Object.getOwnPropertyDescriptor(v, k)!;
        if ("value" in d) stack.push(d.value);
      }
    }
  }
  return out;
}

describe("base snapshot codec on a realistic base", () => {
  it("round-trips with small chunks: digest, prototypes, root, records, hidden properties and parse errors", async () => {
    const memo = newMemo();
    try {
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const table = (memo.records as LeanRecordCache).exportTable();
      const oldRoot = view.snapshot!.root;
      // 97 objects per serialized piece: the graph is written in many pieces that refer back to each other.
      const encoded = encodeGraph({ sha: BASE1, snapshot: view.snapshot!, baseIndex: view.baseIndex!, table, pieceObjects: 97 });
      const file = join(memo.scratch, "snap.bin");
      // 64-byte chunks: every payload and body chunk, fs write and frame goes through the chunker many times.
      const header = await writeSnapshotFile(file, bodyFrames(encoded, 64), () => ({
        format: BASE_SNAPSHOT_FORMAT, ...partsFor(BASE1), codec: "gzip", payloadBytes: encoded.stats.payloadBytes,
        batches: encoded.stats.batches, pieces: encoded.stats.batches + 1,
        spoolBytes: encoded.spoolBytes, records: encoded.records, objects: encoded.objects, digest: encoded.digest,
        writer: "t", writtenAt: "2026-12-31T00:00:00Z",
      }), 64);
      expect(encoded.stats.batches).toBeGreaterThan(5);
      expect(header.uncompressedBytes).toBe(8 + 8 * (header.pieces + 1) + encoded.stats.payloadBytes + 8 + encoded.spoolBytes + 8);

      const spool = new TextSpool(memo.scratch);
      const body = await decodeSnapshotBody(createReadStream(file, { highWaterMark: 100 }), partsFor(BASE1), spool, { deadline: performance.now() + 60_000 });
      expect(body.payload!.length).toBe(encoded.stats.payloadBytes);
      const newRoot = join(memo.scratch, "elsewhere", "base-new");
      const g = restoreGraph(body.payload!, body.header.batches, newRoot, spool);

      expect(restoredDigest(g)).toEqual({ digest: encoded.digest, objects: encoded.objects });
      // Prototypes: every SimilarTexts of the follow-up index works again.
      const followUps = g.baseIndex.followUps as unknown as Record<string, unknown>;
      const similar = Object.keys(followUps).filter((k) => followUps[k] instanceof SimilarTexts);
      expect(similar.sort()).toEqual(["derivedQuestions", "derivedTitles", "findingTexts", "leadTexts", "taskTexts"]);
      // Root: every place that held the old checkout root now holds the new one.
      expect(g.snapshot.root).toBe(newRoot);
      expect(g.snapshot.repo.root).toBe(newRoot);
      expect(allStrings([g.snapshot, g.baseIndex]).filter((x) => x.includes(oldRoot))).toEqual([]);
      // Records: frozen, same bodies, read from the new spool.
      let records = 0;
      for (let i = 0; i < table.recs.length; i++) {
        const before = table.recs[i];
        const after = g.table.recs[i];
        if (!before) continue;
        records++;
        expect(Object.isFrozen(after) && Object.isFrozen(after!.data)).toBe(true);
        expect(after!.body).toBe(before.body);
        expect(Object.getOwnPropertyDescriptor(after, "body")!.get).toBeTypeOf("function");
      }
      expect(records).toBeGreaterThan(40);
      // The witness manifest stays a non-enumerable property (validation reads it; JSON must not show it).
      const bundle = g.snapshot.repo.findings.find((b) => b.dir === "findings/FND-000030")!;
      expect(Object.keys(bundle)).not.toContain("witnessRaw");
      expect((bundle as { witnessRaw?: string }).witnessRaw).toBe(WITNESS);
      // A cached parse error comes back as the same kind of error with the same message.
      const bad = g.table.paths.indexOf("tasks/TASK-000099.md");
      expect(bad).toBeGreaterThanOrEqual(0);
      expect(g.table.errors[bad]).toMatchObject({ name: "FrontMatterError" });
      const adopted = new LeanRecordCache(memo.scratch);
      adopted.adopt(g.table, spool);
      const original = table.errors[table.paths.indexOf("tasks/TASK-000099.md")]!;
      expect(() => adopted.recordBytes("tasks/TASK-000099.md", Buffer.from("not a task record\n"), () => { throw new Error("must not parse"); }))
        .toThrow(expect.objectContaining({ message: original.message }) as Error);
      let thrown: unknown;
      try {
        adopted.recordBytes("tasks/TASK-000099.md", Buffer.from("not a task record\n"), () => ({ data: {}, body: new Uint8Array() }));
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(FrontMatterError);
      adopted.close();
    } finally {
      memo.close();
    }
  });

  it("validates a PR against a restored base exactly as against a built one, and keeps serving it warm", async () => {
    const storeDir = makeScratch();
    const base = realisticBase();
    const t = trusted();
    const pr1 = { ...base, "findings/FND-000040/finding.md": findingRecord("FND-000040") };
    const pr2 = { ...base, "findings/FND-000041/finding.md": "no front matter\n", "tasks/TASK-000099.md": null as unknown as string };
    delete (pr2 as Record<string, string>)["tasks/TASK-000099.md"];
    const trees = { [BASE1]: base, [MERGE1]: pr1, [MERGE2]: pr2 };
    const run = async (memo: TreeValidation, times: StepTimes) => {
      const { gh, merges, downloads } = fakeGitHub(trees);
      merges.set(1, { mergeSha: MERGE1, headSha: HEAD1, baseSha: BASE1 });
      merges.set(2, { mergeSha: MERGE2, headSha: HEAD2, baseSha: BASE1 });
      const ht = new HeadTrees(gh, (memo as TreeValidation & { scratch: string }).scratch, undefined, times);
      try {
        const a = await Effect.runPromise(validateMergeTreeEffect(gh, ht, t, { number: 1, head_sha: HEAD1 }, ["findings/FND-000040/finding.md"], { memo }));
        const b = await Effect.runPromise(validateMergeTreeEffect(gh, ht, t, { number: 2, head_sha: HEAD2 }, ["findings/FND-000041/finding.md", "tasks/TASK-000099.md"], { memo, overlayPaths: ["findings/FND-000041/finding.md", "tasks/TASK-000099.md"] }));
        return { a, b, downloads };
      } finally {
        ht.cleanup();
      }
    };
    const built = newMemo();
    const restored = newMemo();
    try {
      built.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true }, undefined, { tmpDir: built.scratch }));
      const builtTimes = new StepTimes(() => 0);
      const fromBuild = await run(built, builtTimes);
      await built.baseArchives.writePendingSnapshot({ writer: "d-1", elapsedMs: 0 });

      const c = capture();
      restored.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { mode: "enforce" }, c.log));
      const order: string[] = [];
      const restoredTimes = new OrderedTimes(order);
      const fromRestore = await run(restored, restoredTimes);

      expect(fromRestore.a).toEqual(fromBuild.a);
      expect(fromRestore.b).toEqual(fromBuild.b);
      expect(fromRestore.a).toEqual(referenceIssues(pr1, t, ["findings/FND-000040/finding.md"]));
      expect(fromRestore.b.some((i) => i.path === "findings/FND-000041/finding.md" && i.rule === "schema.front-matter")).toBe(true);
      expect(restoredTimes.noted("base_snapshot")).toBe("restored");
      expect(order.filter((s) => s === "build:base_snapshot" || s === "build:base_index")).toEqual([]);
      expect(c.snapshotLines()).toEqual([expect.objectContaining({ mode: "enforce", action: "restore", outcome: "restored" })]);
      // Both instances downloaded the base tarball once (the restore still needs the checkout) and nothing else.
      expect(fromRestore.downloads).toEqual(fromBuild.downloads);
      expect(restored.baseArchives.sha).toBe(BASE1);
    } finally {
      built.close();
      restored.close();
    }
  });

  it("writes a snapshot only after a full build, once, and never for a restored or advanced base", async () => {
    const storeDir = makeScratch();
    const { file, memo } = await writeBase1(storeDir);
    try {
      expect(readFileSync(file).subarray(0, 8).toString("latin1")).toBe("HBSNAPH1");
      // Nothing pending any more: a second call writes nothing.
      const c = capture();
      memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true, mode: "enforce" }, c.log));
      await memo.baseArchives.writePendingSnapshot({ writer: "d-2", elapsedMs: 0 });
      expect(c.snapshotLines()).toEqual([]);
    } finally {
      memo.close();
    }
    // A restored base is not written back.
    const other = newMemo();
    try {
      const c = capture();
      other.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true, mode: "enforce" }, c.log));
      await loadBase(other, { [BASE1]: realisticBase() }, BASE1);
      await other.baseArchives.writePendingSnapshot({ writer: "d-3", elapsedMs: 0 });
      expect(c.snapshotLines().map((l) => `${l.action}:${l.outcome}`)).toEqual(["restore:restored"]);
    } finally {
      other.close();
    }
  });
});

describe("base snapshot restore memory", () => {
  it("never leaves a restored typed array or Buffer pointing into the serialized payload", () => {
    // Every alignment and element size: Node's own DefaultDeserializer returns aligned ones as views.
    const value = {
      bytes: Uint8Array.from([1, 2, 3]),
      buf: Buffer.from("abcdef"),
      ints: Array.from({ length: 8 }, (_, i) => Int32Array.from([i, i + 1])),
      doubles: Array.from({ length: 8 }, (_, i) => Float64Array.from([i / 3])),
      pad: Array.from({ length: 8 }, (_, i) => "x".repeat(i)),
    };
    const ser = new v8.DefaultSerializer();
    ser.writeHeader();
    ser.writeValue(value);
    const payload = ser.releaseBuffer();
    const views = (v: typeof value) => [v.bytes, v.buf, ...v.ints, ...v.doubles];
    // The hazard is real: the stock deserializer aliases at least the byte arrays.
    const stock = new v8.DefaultDeserializer(payload);
    stock.readHeader();
    expect(views(stock.readValue() as typeof value).some((x) => x.buffer === payload.buffer)).toBe(true);
    const copying = new CopyingDeserializer(payload);
    copying.readHeader();
    const restored = copying.readValue() as typeof value;
    expect(views(restored).filter((x) => x.buffer === payload.buffer)).toEqual([]);
    expect(Buffer.isBuffer(restored.buf) && restored.buf.toString()).toBe("abcdef");
    expect([...restored.ints[3]!]).toEqual([3, 4]);
    expect(restored.doubles[2]![0]).toBe(2 / 3);
    expect(restored.ints[5]).toBeInstanceOf(Int32Array);
  });

  it("restores a realistic base with nothing pointing into the payload", async () => {
    const memo = newMemo();
    try {
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const table = (memo.records as LeanRecordCache).exportTable();
      const encoded = encodeGraph({ sha: BASE1, snapshot: view.snapshot!, baseIndex: view.baseIndex!, table, pieceObjects: 97 });
      const payload = Buffer.concat([...encoded.pieces()]);
      const p = deserializePayload(payload, encoded.stats.batches);
      const stamps: ArrayBufferView[] = [];
      const seen = new Set<object>();
      const stack: unknown[] = [p];
      while (stack.length) {
        const v = stack.pop();
        if (!v || typeof v !== "object" || seen.has(v)) continue;
        seen.add(v);
        if (ArrayBuffer.isView(v)) {
          stamps.push(v);
          continue;
        }
        if (v instanceof Map) for (const [k, x] of v) stack.push(k, x);
        else if (v instanceof Set) for (const x of v) stack.push(x);
        else for (const k of Object.keys(v)) stack.push((v as Record<string, unknown>)[k]);
      }
      // The five SimilarTexts stamps plus the table's offsets and lengths.
      expect(stamps.length).toBeGreaterThanOrEqual(7);
      expect(stamps.filter((x) => x.buffer === payload.buffer)).toEqual([]);
    } finally {
      memo.close();
    }
  });
});

describe("base snapshot spools", () => {
  it("closes a spool replaced by adopt once no record can read it, freeing its disk space", async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const dir = makeScratch();
    const cache = new LeanRecordCache(dir);
    const spoolFd = (c: LeanRecordCache) => (c as unknown as { spool: { fd: number } }).spool.fd;
    // Old records exist only inside this function, so they are garbage once it returns.
    const fillAndAdopt = (): { fd: number; ino: number } => {
      const old = cache.recordBytes("a.md", Buffer.from("x"), () => ({ data: { a: 1 }, body: Buffer.from("old body") }));
      expect(old.body).toBe("old body");
      const fd = spoolFd(cache);
      const digest = cache.exportTable().digests[0]!;
      const fresh = cache.newSpool();
      const at = fresh.appendRaw(Buffer.from("new body"));
      const rec = reattachSpooledRecord({ path: "a.md", data: { a: 2 }, body: "" }, fresh, at, 8);
      cache.adopt({ paths: ["a.md"], digests: [digest], recs: [rec], errors: [null], at: [at], length: [8] }, fresh);
      return { fd, ino: fstatSync(fd).ino };
    };
    const { fd, ino } = fillAndAdopt();
    expect(spoolFd(cache)).not.toBe(fd);
    let closed = false;
    for (let i = 0; i < 50 && !closed; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 5));
      try {
        // A reused descriptor number would point at another file.
        closed = fstatSync(fd).ino !== ino;
      } catch {
        closed = true;
      }
    }
    expect(closed).toBe(true);
    // The adopted spool is untouched.
    expect(cache.recordBytes("a.md", Buffer.from("x"), () => {
      throw new Error("must hit");
    }).body).toBe("new body");
    cache.close();
  });
});

describe("base snapshot chunking", () => {
  it("splits any length into ranges of at most the chunk size, including lengths over 2 GiB", () => {
    expect([...chunkRanges(10, 3)]).toEqual([[0, 3], [3, 6], [6, 9], [9, 10]]);
    expect([...chunkRanges(0, 3)]).toEqual([]);
    const big = [...chunkRanges(2 ** 31 + 5, 2 ** 30)];
    expect(big).toEqual([[0, 2 ** 30], [2 ** 30, 2 ** 31], [2 ** 31, 2 ** 31 + 5]]);
    expect(() => [...chunkRanges(1, 0)]).toThrow();
  });

  it("writes a buffer at an offset in small calls and frames bodies in chunks no larger than asked", () => {
    const dir = makeScratch();
    const file = join(dir, "f");
    const fd = openSync(file, "w+");
    try {
      const data = Buffer.from("abcdefghijklmnopqrstuvwxyz");
      writeAllChunked(fd, data, 4, 3);
      const back = Buffer.alloc(30);
      readSync(fd, back, 0, 30, 0);
      expect(back.subarray(4).toString()).toBe("abcdefghijklmnopqrstuvwxyz");
    } finally {
      closeSync(fd);
    }
    const spool = new TextSpool(dir);
    const a = spool.appendLocated("hello world, this is body one");
    spool.appendLocated("unused");
    const b = spool.appendLocated("second");
    const compact = compactBodies([b.at, a.at], [b.length, a.length]);
    const frames = [...bodyFrames(singlePiece(Buffer.from("0123456789"), { runs: compact.runs, spool, spoolBytes: compact.bytes }), 4)];
    expect(frames.every((f) => f.length <= 8)).toBe(true);
    const all = Buffer.concat(frames);
    // magic, piece length, piece, end of pieces, body length, bodies, end magic
    expect(all.readBigUInt64LE(8)).toBe(10n);
    expect(all.subarray(16, 26).toString()).toBe("0123456789");
    expect(all.readBigUInt64LE(26)).toBe(0n);
    expect(all.subarray(42, 42 + compact.bytes).toString()).toBe("hello world, this is body onesecond");
    expect([...compact.newAt]).toEqual([a.length, 0]);
    spool.close();
  });
});

describe("base snapshot graph checks", () => {
  const root = "/tmp/base-root";
  const check = (v: unknown) => surveyGraph([v], { root, digest: true, collect: true });

  it("refuses anything it could not restore exactly", () => {
    class Unregistered {
      x = 1;
    }
    const sealed = Object.seal({ a: 1 });
    const withGetter = Object.defineProperty({}, "x", { get: () => 1, enumerable: true });
    const withSymbol = { [Symbol("s")]: 1 };
    const cases: [unknown, string][] = [
      [{ a: new Unregistered() }, "class:Unregistered"],
      [{ a: new Date(0) }, "class:Date"],
      [{ a: new Error("e") }, "class:Error"],
      [{ a: () => 1 }, "function"],
      [{ a: sealed }, "sealed"],
      [{ a: withGetter }, "accessor"],
      [{ a: withSymbol }, "symbol-property"],
      [new Map([[`${root}/x`, 1]]), "root-in-map-key"],
      [new Set([`${root}/x`]), "root-in-set"],
      [{ [`${root}/x`]: 1 }, "root-in-key"],
      [Object.defineProperty({}, "h", { value: `${root}/x`, enumerable: false }), "root-in-hidden"],
      // v8 keeps an array's named properties (unchecked by the walk) and drops a Map's, Set's or typed array's.
      [Object.assign([1, 2], { where: `${root}/f.md` }), "array-property"],
      [Object.assign([], { n: 1 }), "array-property"],
      [Object.assign(new Map(), { n: 1 }), "map-property"],
      [Object.assign(new Set(), { n: 1 }), "set-property"],
      [Object.assign(new Int32Array(4), { n: 1 }), "typed-array-property"],
      [Object.assign([1], { [Symbol("s")]: 1 }), "array-property"],
    ];
    for (const [value, reason] of cases) {
      expect(() => check(value), reason).toThrow(expect.objectContaining({ reason: "unsupported-graph", message: expect.stringContaining(reason) }) as Error);
    }
  });

  it("collects null prototypes, registered classes, frozen objects, hidden properties and root strings", () => {
    const nullProto = Object.assign(Object.create(null) as object, { a: 1 });
    const frozen = Object.freeze({ b: 2 });
    const hidden = Object.defineProperty({ c: 3 }, "witnessRaw", { value: "{}", enumerable: false, writable: true, configurable: true });
    const texts = new SimilarTexts();
    const value = { nullProto, frozen, hidden, texts, path: `${root}/x/y`, list: [root], map: new Map([["k", root]]) };
    const s = check(value);
    expect(s.protos.map(([n, l]) => [n, l.length])).toEqual([["null", 1], ["SimilarTexts", 1]]);
    expect(s.frozen).toContain(frozen);
    expect(s.hidden).toEqual([[hidden, "witnessRaw", "{}", 3]]);
    expect(s.rootRefs).toEqual(expect.arrayContaining([[value, "path"], [value.list, 0], [value.map, "k"]]));
    expect(s.rootRefs).toHaveLength(3);
    // The digest does not depend on where the root is, and does depend on hidden values.
    const moved = { nullProto, frozen, hidden, texts, path: "/elsewhere/longer-root/x/y", list: ["/elsewhere/longer-root"], map: new Map([["k", "/elsewhere/longer-root"]]) };
    expect(surveyGraph([moved], { root: "/elsewhere/longer-root", digest: true, collect: false }).digest).toBe(s.digest);
    const changed = Object.defineProperty({ c: 3 }, "witnessRaw", { value: "{\"x\":1}", enumerable: false });
    expect(check({ ...value, hidden: changed }).digest).not.toBe(s.digest);
  });

  it("still accepts sparse arrays and plain typed arrays, and numbers more objects than one Map holds", () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3];
    const value = { sparse, typed: new Float64Array([1, 2]), empty: [], m: new Map([["a", [1]]]) };
    expect(() => check(value)).not.toThrow();
    // Tiny shards: the same objects, ids and digest as one shard.
    const shared = { x: 1 };
    const graph = { a: [shared, shared, { y: [shared] }], b: new Set([shared]) };
    const one = surveyGraph([graph], { root, digest: true, collect: true });
    const many = surveyGraph([graph], { root, digest: true, collect: true, shardObjects: 2 });
    expect(many.digest).toBe(one.digest);
    expect(many.objects).toBe(one.objects);
    const ids = new ObjectIds(2);
    const objs = Array.from({ length: 7 }, () => ({}));
    expect(objs.map((o) => ids.add(o))).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(objs.map((o) => ids.get(o))).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(ids.size).toBe(7);
    expect(ids.get({})).toBeUndefined();
  });

  it("registers exactly the classes a realistic base holds (a new class in a base fails here until registered)", async () => {
    expect([...SNAPSHOT_CLASSES.keys()]).toEqual(["SimilarTexts"]);
    // An independent walk of a built base: every prototype other than the built-ins the codec handles must be a
    // registered class. A new class reachable from the base graph shows up here by its constructor name.
    const memo = newMemo();
    try {
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const table = (memo.records as LeanRecordCache).exportTable();
      const builtIns = new Set<object | null>([Object.prototype, Array.prototype, Map.prototype, Set.prototype, null]);
      const registered = new Map([...SNAPSHOT_CLASSES].map(([n, p]) => [p, n]));
      const found = new Set<string>();
      const seen = new Set<object>();
      const stack: unknown[] = [view.snapshot, view.baseIndex, table.recs, table.errors];
      while (stack.length) {
        const v = stack.pop();
        if (!v || typeof v !== "object" || seen.has(v)) continue;
        seen.add(v);
        if (ArrayBuffer.isView(v)) continue;
        const proto = Object.getPrototypeOf(v) as object | null;
        if (!builtIns.has(proto)) found.add(registered.get(proto!) ?? `unregistered:${(proto as { constructor?: { name?: string } }).constructor?.name}`);
        if (v instanceof Map) for (const [k, x] of v) stack.push(k, x);
        else if (v instanceof Set) for (const x of v) stack.push(x);
        else for (const k of Object.getOwnPropertyNames(v)) {
          const d = Object.getOwnPropertyDescriptor(v, k)!;
          if ("value" in d) stack.push(d.value);
        }
      }
      expect([...found].sort()).toEqual([...SNAPSHOT_CLASSES.keys()].sort());
    } finally {
      memo.close();
    }
  });

  it("refuses a graph with a record the table does not list (its spooled body would be lost)", async () => {
    const memo = newMemo();
    try {
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const table = (memo.records as LeanRecordCache).exportTable();
      const i = table.recs.findIndex((r, k) => r && table.length[k]! > 0);
      const short = { ...table, paths: table.paths.filter((_, k) => k !== i), digests: table.digests.filter((_, k) => k !== i), recs: table.recs.filter((_, k) => k !== i), errors: table.errors.filter((_, k) => k !== i), at: table.at.filter((_, k) => k !== i), length: table.length.filter((_, k) => k !== i) };
      // The walk sees its body getter first; the count of suppressed body reads while serializing is a second guard.
      expect(() => encodeGraph({ sha: BASE1, snapshot: view.snapshot!, baseIndex: view.baseIndex!, table: short }))
        .toThrow(expect.objectContaining({ reason: "unsupported-graph", message: expect.stringContaining("(accessor)") }) as Error);
      // Suppression only lasts for the call.
      expect(withBodyReadsSuppressed(() => table.recs[i]!.body).value).toBe("");
      expect(table.recs[i]!.body.length).toBeGreaterThan(0);
    } finally {
      memo.close();
    }
  });

  it("logs and skips a write when the base holds an unregistered class, storing nothing", async () => {
    const storeDir = makeScratch();
    const memo = newMemo();
    try {
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      class Sneaky {}
      (view.snapshot!.repo as unknown as Record<string, unknown>).extra = new Sneaky();
      const c = capture();
      const s = snapshots(localDirBaseSnapshotStore(storeDir), { write: true }, c.log, { tmpDir: memo.scratch });
      const out = await s.write({ sha: BASE1, snapshot: view.snapshot!, baseIndex: view.baseIndex! }, (memo.records as LeanRecordCache).exportTable(), { writer: "d", elapsedMs: 0 });
      expect(out).toBe("skipped");
      expect(c.snapshotLines()).toEqual([expect.objectContaining({ action: "skip", reason: "unsupported-graph", detail: "class:Sneaky" })]);
      expect(walkFiles(storeDir).filter((f) => f.endsWith(".bin"))).toEqual([]);
    } finally {
      memo.close();
    }
  });
});

describe("base snapshot keys, headers and stores", () => {
  it("keys by format, commit, code and policy, and refuses a header that does not match its key", () => {
    const p = partsFor(BASE1);
    expect(baseSnapshotKey(p)).toBe(`base-snapshots/v${BASE_SNAPSHOT_FORMAT}/${BASE1}/${CODE}/${p.policyKeysHash}.bin`);
    expect(() => baseSnapshotKey({ ...p, sha: "main" })).toThrow();
    expect(() => baseSnapshotKey({ ...p, codeHash: "../x" })).toThrow();
    const h: SnapshotHeader = {
      format: BASE_SNAPSHOT_FORMAT, ...p, codec: "gzip", compressedBytes: 1, compressedSha256: "0".repeat(64), uncompressedBytes: 8 + 8 * 3 + 3 + 8 + 4 + 8,
      payloadBytes: 3, batches: 1, pieces: 2, spoolBytes: 4, records: 1, objects: 1, digest: "d", writer: "w", writtenAt: "t",
    };
    expect(parseHeader(encodeHeader(h), p)).toEqual(h);
    const reasons: [Partial<SnapshotHeader> | BaseSnapshotKeyParts, string, boolean][] = [
      [{ format: 2 }, "format-mismatch", false],
      [{ ...p, sha: BASE2 }, "sha-mismatch", true],
      [{ ...p, codeHash: "other-build" }, "code-mismatch", true],
      [{ ...p, policyKeysHash: "1".repeat(64) }, "policy-mismatch", true],
      [{ uncompressedBytes: 7 }, "bad-header", false],
      [{ batches: 2 }, "bad-header", false],
      // Node's deserializer aborts the process for a typed array past 4 GiB: such a payload is never read.
      [{ payloadBytes: 2 ** 32, uncompressedBytes: 8 + 8 * 3 + 2 ** 32 + 8 + 4 + 8 }, "too-large", false],
      [{ payloadBytes: MAX_PAYLOAD_BYTES + 1, uncompressedBytes: 8 + 8 * 3 + MAX_PAYLOAD_BYTES + 1 + 8 + 4 + 8 }, "too-large", false],
    ];
    for (const [change, reason, asExpect] of reasons) {
      const run = () => (asExpect ? parseHeader(encodeHeader(h), change as BaseSnapshotKeyParts) : parseHeader(encodeHeader({ ...h, ...change }), p));
      expect(run, reason).toThrow(expect.objectContaining({ reason }) as Error);
    }
    expect(() => parseHeader(Buffer.alloc(HEADER_BYTES), p)).toThrow(expect.objectContaining({ reason: "bad-header" }) as Error);
  });

  it("never replaces a stored snapshot: concurrent writers store it once", async () => {
    const storeDir = makeScratch();
    const memo = newMemo();
    try {
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const table = (memo.records as LeanRecordCache).exportTable();
      const base = { sha: BASE1, snapshot: view.snapshot!, baseIndex: view.baseIndex! };
      const store = localDirBaseSnapshotStore(storeDir);
      const c = capture();
      const w1 = snapshots(store, { write: true }, c.log, { tmpDir: memo.scratch });
      const w2 = snapshots(store, { write: true }, c.log, { tmpDir: memo.scratch });
      const outcomes = await Promise.all([w1.write(base, table, { writer: "d1", elapsedMs: 0 }), w2.write(base, table, { writer: "d2", elapsedMs: 0 })]);
      expect(outcomes.sort()).toEqual(["skipped", "stored"]);
      expect(c.snapshotLines().map((l) => l.reason ?? l.outcome).sort()).toEqual(["claimed", "stored"]);
      // Without the claim (a writer whose claim window passed), the put itself refuses to replace.
      const key = baseSnapshotKey(partsFor(BASE1));
      const stored = readFileSync(join(storeDir, key));
      const other = join(memo.scratch, "other.bin");
      writeFileSync(other, "different bytes");
      expect(await store.putFile(key, other)).toBe("present");
      expect(readFileSync(join(storeDir, key)).equals(stored)).toBe(true);
      // A third writer sees it and stops before encoding.
      expect(await snapshots(store, { write: true }, c.log).write(base, table, { writer: "d3", elapsedMs: 0 })).toBe("skipped");
      expect(c.snapshotLines().at(-1)).toMatchObject({ reason: "present" });
    } finally {
      memo.close();
    }
  });

  it("puts to S3 only with If-None-Match (putIfAbsent), from a file with its length, and claims per window", async () => {
    const calls: { key: string; body: unknown; opts: unknown }[] = [];
    let answer = true;
    const fake = {
      putIfAbsentEffect: (_b: string, key: string, body: unknown, opts: unknown) => {
        calls.push({ key, body, opts });
        // Read the upload as S3 would (a file stream is opened lazily).
        const drain = body && typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
          ? (async () => {
              for await (const _ of body as AsyncIterable<unknown>) void _;
            })()
          : Promise.resolve();
        return Effect.promise(() => drain.then(() => answer));
      },
      headEffect: (_b: string, key: string) => Effect.succeed(key.endsWith("present.bin") ? { size: 1 } : undefined),
      getStreamEffect: () => Effect.succeed(undefined),
    };
    const store = s3BaseSnapshotStore(fake as never, "bucket");
    const dir = makeScratch();
    const file = join(dir, "f.bin");
    writeFileSync(file, "12345");
    expect(await store.putFile("base-snapshots/v1/x.bin", file)).toBe("stored");
    answer = false;
    expect(await store.putFile("base-snapshots/v1/x.bin", file)).toBe("present");
    expect(calls[0]!.opts).toEqual({ contentType: "application/octet-stream", contentLength: 5 });
    expect(await store.claim("base-snapshots/v1/x.bin", 25 * 60_000)).toBe(false);
    expect(calls.at(-1)!.key).toBe("base-snapshots/v1/x.bin.claim-2");
    expect(await store.exists("base-snapshots/v1/present.bin")).toBe(true);
    expect(await store.exists("base-snapshots/v1/absent.bin")).toBe(false);
    expect(await store.get("base-snapshots/v1/absent.bin")).toBeUndefined();
  });

  it("reads settings from the environment, off by default, and never fails on a bad value", () => {
    expect(baseSnapshotSettingsFromEnv({}).settings).toEqual(DEFAULT_BASE_SNAPSHOT_SETTINGS);
    expect(DEFAULT_BASE_SNAPSHOT_SETTINGS).toMatchObject({ mode: "off", write: false, shadowSample: 0.1 });
    const ok = baseSnapshotSettingsFromEnv({ HYGIENE_BASE_SNAPSHOT_MODE: "enforce", HYGIENE_BASE_SNAPSHOT_WRITE: "on", HYGIENE_BASE_SNAPSHOT_SHADOW_SAMPLE: "0.5", HYGIENE_BASE_SNAPSHOT_CODEC: "gzip" });
    expect(ok.problems).toEqual([]);
    expect(ok.settings).toMatchObject({ mode: "enforce", write: true, shadowSample: 0.5, codec: "gzip" });
    const bad = baseSnapshotSettingsFromEnv({ HYGIENE_BASE_SNAPSHOT_MODE: "yes", HYGIENE_BASE_SNAPSHOT_WRITE: "true", HYGIENE_BASE_SNAPSHOT_SHADOW_SAMPLE: "2", HYGIENE_BASE_SNAPSHOT_WRITE_MAX_RSS_MB: "lots" });
    expect(bad.settings).toMatchObject({ mode: "off", write: false, shadowSample: 0.1, writeMaxRssMb: DEFAULT_BASE_SNAPSHOT_SETTINGS.writeMaxRssMb });
    expect(bad.problems).toEqual(["HYGIENE_BASE_SNAPSHOT_MODE", "HYGIENE_BASE_SNAPSHOT_WRITE", "HYGIENE_BASE_SNAPSHOT_SHADOW_SAMPLE", "HYGIENE_BASE_SNAPSHOT_WRITE_MAX_RSS_MB"]);
  });

  it("identifies the code by an explicit build id or the deployed bundle, else not at all", () => {
    expect(resolveCodeHash({ HYGIENE_BASE_SNAPSHOT_BUILD_ID: "rel-abc123" })).toMatch(/^rel-abc123\.rt-[0-9a-f]{12}$/);
    expect(resolveCodeHash({ HYGIENE_BASE_SNAPSHOT_BUILD_ID: "bad id/../" })).toBeUndefined();
    const read = (p: string) => (p === "/var/task/index.mjs" ? Buffer.from("bundle") : (() => { throw new Error("ENOENT"); })());
    expect(resolveCodeHash({ LAMBDA_TASK_ROOT: "/var/task" }, read)).toMatch(/^bundle-[0-9a-f]{32}$/);
    // The Node/V8 runtime is part of the key: AWS can patch nodejs22.x under the same bundle and build id.
    expect(resolveCodeHash({ LAMBDA_TASK_ROOT: "/var/task" }, read, "v22.11.0/12.4.254.21-node.21"))
      .not.toBe(resolveCodeHash({ LAMBDA_TASK_ROOT: "/var/task" }, read, "v22.12.0/12.4.254.21-node.22"));
    expect(resolveCodeHash({ HYGIENE_BASE_SNAPSHOT_BUILD_ID: "rel-1" }, read, "a"))
      .not.toBe(resolveCodeHash({ HYGIENE_BASE_SNAPSHOT_BUILD_ID: "rel-1" }, read, "b"));
    expect(resolveCodeHash({ HYGIENE_BASE_SNAPSHOT_BUILD_ID: "r".repeat(101) })).toBeUndefined();
    expect(resolveCodeHash({ LAMBDA_TASK_ROOT: "/nowhere" }, read)).toBeUndefined();
    expect(resolveCodeHash({})).toBeUndefined();
  });
});

describe("BaseArchiveCache with base snapshots", () => {
  it("shadow: restores, compares the digest, drops it and collects garbage before it builds", async () => {
    const storeDir = makeScratch();
    (await writeBase1(storeDir)).memo.close();
    const memo = newMemo();
    const order: string[] = [];
    const c = capture();
    const log = makeLogger({ fn: "hygiene" }, (line) => {
      const l = JSON.parse(line) as Record<string, unknown>;
      if (l.msg === "hygiene.base-snapshot") order.push(`${l.action}:${l.outcome}`);
      c.lines.push(l);
    });
    try {
      const cache = new BaseArchiveCache(() => {
        order.push("gc");
        return true;
      });
      Object.defineProperty(memo, "baseArchives", { value: cache });
      cache.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { mode: "shadow", shadowSample: 1 }, log));
      const times = new OrderedTimes(order);
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1, times);
      // The restored graph is dropped and collected before the build allocates: never two graphs at once.
      expect(order).toEqual(["shadow:match", "gc", "build:base_snapshot", "build:base_index"]);
      expect(c.snapshotLines()[0]).toMatchObject({ mode: "shadow", action: "shadow", match: true, base_sha: BASE1 });
      expect(c.snapshotLines()[0]).toHaveProperty("restore_ms");
      expect(c.snapshotLines()[0]).toHaveProperty("deserialize_ms");
      expect(c.snapshotLines()[0]).toHaveProperty("bytes");
      expect(view.snapshot && view.baseIndex).toBeTruthy();
      expect(times.noted("base_snapshot")).toBe("shadow");
      cache.close();
    } finally {
      memo.close();
    }
  });

  it("shadow: an unsampled run neither reads the store nor collects garbage", async () => {
    const memo = newMemo();
    const reads: string[] = [];
    const store: BaseSnapshotStore = {
      exists: async () => (reads.push("exists"), false),
      get: async () => (reads.push("get"), undefined),
      putFile: async () => "stored",
      claim: async () => true,
    };
    try {
      memo.baseArchives.useSnapshots(new BaseSnapshots(settings({ mode: "shadow", shadowSample: 0.1 }), store, CODE, capture().log, { random: () => 0.5 }));
      await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      expect(reads).toEqual([]);
    } finally {
      memo.close();
    }
  });

  /** A copy of the stored BASE1 snapshot, damaged by `damage`, served from a store under the right key. */
  async function damagedStore(damage: (bytes: Buffer, file: string) => Buffer | AsyncIterable<Uint8Array> | "throw" | "hang" | undefined): Promise<BaseSnapshotStore> {
    const storeDir = makeScratch();
    const { file, memo } = await writeBase1(storeDir);
    memo.close();
    const local = localDirBaseSnapshotStore(storeDir);
    const out = damage(readFileSync(file), file);
    return {
      ...local,
      get: async (key) => {
        if (out === "throw") throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        if (out === "hang") return new Promise(() => {});
        if (out === undefined) return local.get(key);
        if (Buffer.isBuffer(out)) {
          const copy = join(dirname(file), "damaged.bin");
          writeFileSync(copy, out);
          return createReadStream(copy, { highWaterMark: 4096 });
        }
        return out;
      },
    };
  }

  function withBody(bytes: Buffer, f: (h: SnapshotHeader) => Partial<SnapshotHeader>): Buffer {
    const h = parseHeader(bytes.subarray(0, HEADER_BYTES), partsFor(BASE1));
    return Buffer.concat([encodeHeader({ ...h, ...f(h) }), bytes.subarray(HEADER_BYTES)]);
  }

  it.each([
    ["not stored", "miss", "not-found", () => {
      throw new Error("unused");
    }],
    ["the store fails", "fallback", "error:ECONNRESET", () => "throw" as const],
    ["the store never answers", "fallback", "timeout", () => "hang" as const],
    ["the body stalls", "fallback", "timeout", (b: Buffer) => (async function* () {
      yield b.subarray(0, HEADER_BYTES + 100);
      await new Promise(() => {});
    })()],
    ["the body is cut short", "fallback", "truncated", (b: Buffer) => b.subarray(0, b.length - 1000)],
    ["a stored byte is damaged", "fallback", "sha256-mismatch", (b: Buffer) => {
      const d = Buffer.from(b);
      d[HEADER_BYTES + Math.floor((d.length - HEADER_BYTES) / 2)]! ^= 0xff;
      return d;
    }],
    ["the header's hash is wrong", "fallback", "sha256-mismatch", (b: Buffer) => withBody(b, () => ({ compressedSha256: "0".repeat(64) }))],
    ["the header is garbage", "fallback", "bad-header", (b: Buffer) => Buffer.concat([Buffer.alloc(HEADER_BYTES, 7), b.subarray(HEADER_BYTES)])],
    ["the header names other code", "fallback", "code-mismatch", (b: Buffer) => withBody(b, () => ({ codeHash: "other-build" }))],
    ["the header names another format", "fallback", "format-mismatch", (b: Buffer) => withBody(b, () => ({ format: 99 }))],
  ] as const)("enforce falls back to the build when %s", async (_what, outcome, reason, damage) => {
    const store = outcome === "miss" ? localDirBaseSnapshotStore(makeScratch()) : await damagedStore(damage as never);
    const memo = newMemo();
    const c = capture();
    const order: string[] = [];
    try {
      memo.baseArchives.useSnapshots(snapshots(store, { mode: "enforce", restoreTimeoutMs: 300 }, c.log));
      const times = new OrderedTimes(order);
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1, times);
      expect(c.snapshotLines()).toEqual([expect.objectContaining({ mode: "enforce", action: "restore", outcome, reason })]);
      expect(order).toEqual(["build:base_snapshot", "build:base_index"]);
      // The built base is complete and the record cache holds the build's records.
      expect(view.snapshot!.root).toBe(memo.baseArchives.activeRoot);
      const table = (memo.records as LeanRecordCache).exportTable();
      expect(view.snapshot!.repo.tasks.every((t) => table.recs.includes(t))).toBe(true);
    } finally {
      memo.close();
    }
  });

  it("enforce falls back when the verified payload is not a snapshot (deserialize or fix-up fails)", async () => {
    const storeDir = makeScratch();
    const key = baseSnapshotKey(partsFor(BASE1));
    const file = join(storeDir, key);
    mkdirSync(dirname(file), { recursive: true });
    const payload = v8.serialize({ format: BASE_SNAPSHOT_FORMAT, root: "/x", snapshot: {}, baseIndex: {}, table: {}, protos: [["Nope", [{}]]], frozen: [], rootRefs: [], hidden: [] });
    const spool = new TextSpool(storeDir);
    await writeSnapshotFile(file, bodyFrames(singlePiece(payload, { runs: [], spool, spoolBytes: 0 })), () => ({
      format: BASE_SNAPSHOT_FORMAT, ...partsFor(BASE1), codec: "gzip", payloadBytes: payload.length, batches: 0, pieces: 1, spoolBytes: 0, records: 0, objects: 0, digest: "x", writer: "t", writtenAt: "t",
    }));
    spool.close();
    const memo = newMemo();
    const c = capture();
    try {
      memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { mode: "enforce" }, c.log));
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      expect(c.snapshotLines()).toEqual([expect.objectContaining({ outcome: "fallback", reason: "unknown-class" })]);
      expect(view.snapshot && view.baseIndex).toBeTruthy();
    } finally {
      memo.close();
    }
  });

  it("enforce restores on a warm reload too, after letting go of the warm base", async () => {
    const storeDir = makeScratch();
    const files2 = { ...realisticBase(), "findings/FND-000050/finding.md": findingRecord("FND-000050") };
    // Store BASE2's snapshot.
    const writer = newMemo();
    writer.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true }, undefined, { tmpDir: writer.scratch }));
    await loadBase(writer, { [BASE2]: files2 }, BASE2);
    await writer.baseArchives.writePendingSnapshot({ writer: "d", elapsedMs: 0 });
    writer.close();

    const memo = newMemo();
    const gcs: (string | undefined)[] = [];
    const cache = new BaseArchiveCache(() => {
      gcs.push(cache.sha);
      return true;
    });
    Object.defineProperty(memo, "baseArchives", { value: cache });
    const c = capture();
    try {
      cache.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { mode: "enforce" }, c.log));
      await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const oldRoot = cache.activeRoot!;
      const base1Records = new Set<object>((memo.records as LeanRecordCache).exportTable().recs.filter((r) => r !== null));
      const { view } = await loadBase(memo, { [BASE2]: files2 }, BASE2);
      expect(c.snapshotLines().map((l) => `${l.outcome}:${l.base_sha === BASE1 ? 1 : 2}`)).toEqual(["miss:1", "cache-cleared:2", "restored:2"]);
      // The warm base was dropped (and collected) before the restore, and so were the record cache's previous
      // records once the snapshot was known to exist: no two graphs.
      expect(gcs.slice(0, 2)).toEqual([undefined, undefined]);
      expect(c.snapshotLines()[1]).toMatchObject({ action: "restore", cached: expect.any(Number) });
      // The cache now holds only the restored records, none of BASE1's.
      const after = (memo.records as LeanRecordCache).exportTable().recs.filter((r) => r !== null);
      expect(after.length).toBeGreaterThan(40);
      expect(after.some((r) => base1Records.has(r))).toBe(false);
      expect(view.snapshot!.root).not.toBe(oldRoot);
      expect(view.snapshot!.repo.findings.some((b) => b.dir === "findings/FND-000050")).toBe(true);
      cache.close();
    } finally {
      memo.close();
    }
  });

  it("enforce: a long walk ahead restores the target's snapshot instead; a short one or a behind target walks", async () => {
    const compares: string[] = [];
    const gh = {
      repo: REPO,
      compareCommits: async (b: string, h: string) => {
        compares.push(`${b[0]}..${h[0]}`);
        return { status: "ahead", ahead_by: 600, behind_by: 0, total_commits: 600, commits: [], files: [] };
      },
      graphqlEffect: () => Effect.succeed({}),
    };
    const root = makeScratch();
    const checkout = new ArchiveCheckout(root);
    checkout.add(join(root, "a.md"), Buffer.from("a"));
    checkout.seal();
    const reasons: string[] = [];
    const run = (preferReload?: (n: number) => boolean | Promise<boolean>) =>
      Effect.runPromise(advanceBaseCheckoutEffect(gh as never, BASE1, checkout, BASE2, {
        shouldKeepPath: () => true, isRateLimitError: () => false, onFallback: (r) => reasons.push(r), ...(preferReload ? { preferReload } : {}),
      }));
    expect(await run((n) => n > 250)).toBeUndefined();
    expect(reasons).toEqual(["snapshot-preferred"]);
    expect(compares).toEqual(["1..2"]);
    let before = reasons.length;
    await run((n) => n > 1000);
    expect(reasons.slice(before)).not.toContain("snapshot-preferred");
    expect(compares.length).toBeGreaterThanOrEqual(2);
    // A behind target is never offered: it stays an ephemeral view on the warm base.
    gh.compareCommits = async (b: string, h: string) => {
      compares.push(`${b[0]}..${h[0]}`);
      return { status: "behind", ahead_by: 0, behind_by: 600, total_commits: 600, commits: [], files: [] };
    };
    const asked: number[] = [];
    before = reasons.length;
    await run((n) => (asked.push(n), true));
    expect(asked).toEqual([]);
    expect(reasons.slice(before)).not.toContain("snapshot-preferred");
    // The check may be asynchronous (the store is asked only for a long walk); a failing check walks as usual.
    gh.compareCommits = async (b: string, h: string) => {
      compares.push(`${b[0]}..${h[0]}`);
      return { status: "ahead", ahead_by: 600, behind_by: 0, total_commits: 600, commits: [], files: [] };
    };
    before = reasons.length;
    expect(await run(async (n) => n > 250)).toBeUndefined();
    expect(reasons.slice(before)).toEqual(["snapshot-preferred"]);
    before = reasons.length;
    await run(async () => {
      throw new Error("store down");
    });
    expect(reasons.slice(before)).not.toContain("snapshot-preferred");
  });

  it("enforce asks the store about a warm walk only when it is longer than walkMaxCommits", async () => {
    const files2 = { ...realisticBase(), "findings/FND-000050/finding.md": findingRecord("FND-000050") };
    const heads: string[] = [];
    const local = localDirBaseSnapshotStore(makeScratch());
    const store: BaseSnapshotStore = { ...local, exists: async (k) => (heads.push(k), local.exists(k)) };
    const memo = newMemo();
    try {
      memo.baseArchives.useSnapshots(snapshots(store, { mode: "enforce", walkMaxCommits: 250 }, capture().log));
      await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      // A warm advance that needs no long walk (here the compare says identical): no HEAD before or during it.
      const { gh } = fakeGitHub({ [BASE1]: realisticBase(), [BASE2]: files2 });
      (gh as unknown as { compareCommits: () => Promise<unknown> }).compareCommits = async () => ({ status: "identical", ahead_by: 0, behind_by: 0, total_commits: 0, commits: [], files: [] });
      const trees = new HeadTrees(gh, memo.scratch);
      await Effect.runPromise(memo.baseArchives.loadEffect(trees, BASE2, gh, { policy: trusted().policy, records: memo.records }));
      expect(memo.baseArchives.sha).toBe(BASE2);
      expect(heads).toEqual([]);
    } finally {
      memo.close();
    }
  });

  it("skips the write when the instance is near its memory limit or its timeout, or the base moved on", async () => {
    const storeDir = makeScratch();
    for (const [o, ctx, reason] of [
      [{ writeMaxRssMb: 1 }, { elapsedMs: 0 }, "rss"],
      [{}, { elapsedMs: 700_000 }, "elapsed"],
    ] as const) {
      const memo = newMemo();
      const c = capture();
      try {
        memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true, ...o }, c.log, { tmpDir: memo.scratch }));
        await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
        await memo.baseArchives.writePendingSnapshot({ writer: "d", ...ctx });
        expect(c.snapshotLines()).toEqual([expect.objectContaining({ action: "skip", reason })]);
      } finally {
        memo.close();
      }
    }
    const memo = newMemo();
    const c = capture();
    try {
      memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true }, c.log, { tmpDir: memo.scratch }));
      await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      await memo.baseArchives.release();
      await memo.baseArchives.writePendingSnapshot({ writer: "d", elapsedMs: 0 });
      expect(c.snapshotLines()).toEqual([]);
      expect(walkFiles(storeDir).filter((f) => f.endsWith(".bin"))).toEqual([]);
    } finally {
      memo.close();
    }
  });
  it("enforce on a warm reload with no stored snapshot keeps the record cache, so the build reuses it", async () => {
    const files2 = { ...realisticBase(), "findings/FND-000050/finding.md": findingRecord("FND-000050") };
    const memo = newMemo();
    const cache = new BaseArchiveCache(() => true);
    Object.defineProperty(memo, "baseArchives", { value: cache });
    const c = capture();
    try {
      cache.useSnapshots(snapshots(localDirBaseSnapshotStore(makeScratch()), { mode: "enforce" }, c.log));
      await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const hitsBefore = memo.records.stats.hits;
      await loadBase(memo, { [BASE2]: files2 }, BASE2);
      expect(c.snapshotLines().map((l) => `${l.action}:${l.outcome}`)).toEqual(["restore:miss", "restore:miss"]);
      // Every unchanged file of BASE2 was a cache hit: nothing was cleared.
      expect(memo.records.stats.hits - hitsBefore).toBeGreaterThan(40);
      cache.close();
    } finally {
      memo.close();
    }
  });

  it("shadow never restores beside a warm record cache (a warm reload), and needs the time for the build after it", async () => {
    const storeDir = makeScratch();
    (await writeBase1(storeDir)).memo.close();
    const files2 = { ...realisticBase(), "findings/FND-000050/finding.md": findingRecord("FND-000050") };
    const memo = newMemo();
    const c = capture();
    const reads: string[] = [];
    const local = localDirBaseSnapshotStore(storeDir);
    const store: BaseSnapshotStore = { ...local, get: async (k) => (reads.push(k), local.get(k)) };
    try {
      // BASE2 has no snapshot (a miss) and leaves the cache warm; a reload to BASE1 must then skip the shadow.
      memo.baseArchives.useSnapshots(snapshots(store, { mode: "shadow", shadowSample: 1 }, c.log));
      await loadBase(memo, { [BASE2]: files2 }, BASE2);
      expect(c.snapshotLines().map((l) => `${l.action}:${l.outcome}`)).toEqual(["shadow:miss"]);
      await memo.baseArchives.release();
      await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      expect(c.snapshotLines().at(-1)).toMatchObject({ action: "skip", reason: "shadow-warm-cache" });
      expect(reads).toHaveLength(1);
    } finally {
      memo.close();
    }
    // Too little of the invocation left: no restore at all.
    const cold = newMemo();
    const c2 = capture();
    try {
      let t = 0;
      const s = new BaseSnapshots(settings({ mode: "shadow", shadowSample: 1 }), store, CODE, c2.log, { random: () => 0, now: () => t });
      s.startInvocation(SHADOW_MIN_REMAINING_MS + 10_000);
      t = 20_000;
      cold.baseArchives.useSnapshots(s);
      await loadBase(cold, { [BASE1]: realisticBase() }, BASE1);
      expect(c2.snapshotLines()).toEqual([expect.objectContaining({ action: "skip", reason: "shadow-time" })]);
      expect(reads).toHaveLength(1);
    } finally {
      cold.close();
    }
  });

  it("a write stops at the invocation's deadline, when memory grows past its headroom, or when the payload is too large", async () => {
    const memo = newMemo();
    try {
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const base = { sha: BASE1, snapshot: view.snapshot!, baseIndex: view.baseIndex! };
      const table = (memo.records as LeanRecordCache).exportTable();
      const storeDirs: string[] = [];
      const run = async (deps: ConstructorParameters<typeof BaseSnapshots>[4], start?: (s: BaseSnapshots) => void) => {
        const c = capture();
        // A store of its own each time (a stopped write keeps its claim for the window).
        const storeDir = makeScratch();
        storeDirs.push(storeDir);
        const s = new BaseSnapshots(settings({ write: true, writeMaxRssMb: 1_000 }), localDirBaseSnapshotStore(storeDir), CODE, c.log, { random: () => 0, pieceObjects: 50, tmpDir: memo.scratch, ...deps });
        start?.(s);
        const out = await s.write(base, table, { writer: "d", elapsedMs: 0 });
        return { out, lines: c.snapshotLines() };
      };
      // Under a minute left: not even started.
      let t = 0;
      let r = await run({ now: () => t }, (s) => s.startInvocation(50_000));
      expect(r).toEqual({ out: "skipped", lines: [expect.objectContaining({ action: "skip", reason: "deadline" })] });
      // The clock runs past the deadline while pieces are serialized.
      t = 0;
      r = await run({ now: () => (t += 1_000) }, (s) => s.startInvocation(100_000));
      expect(r).toEqual({ out: "skipped", lines: [expect.objectContaining({ action: "write", outcome: "stopped", reason: "deadline" })] });
      // RSS climbs past the starting limit plus the headroom during the write.
      let rss = 0;
      r = await run({ rssBytes: () => (rss += 200 * 2 ** 20) });
      expect(r).toEqual({ out: "skipped", lines: [expect.objectContaining({ action: "write", outcome: "stopped", reason: "rss-during" })] });
      // A payload past the cap (4 GiB in production) is never stored.
      r = await run({ maxPayloadBytes: 1_000 });
      expect(r).toEqual({ out: "skipped", lines: [expect.objectContaining({ action: "write", outcome: "stopped", reason: "too-large" })] });
      expect(storeDirs.flatMap((d) => walkFiles(d)).filter((f) => f.endsWith(".bin"))).toEqual([]);
      expect(readdirSync(memo.scratch).filter((f) => f.startsWith("hygiene-snapshot-"))).toEqual([]);
    } finally {
      memo.close();
    }
  });

  it("cuts off an S3 upload that runs past its time and rejects with a timeout", async () => {
    let destroyed: unknown;
    const fake = {
      putIfAbsentEffect: (_b: string, _k: string, body: { on(e: string, f: (e: unknown) => void): void }) => {
        body.on("error", (e) => (destroyed = e));
        return Effect.promise(() => new Promise<boolean>(() => {}));
      },
      headEffect: () => Effect.succeed(undefined),
      getStreamEffect: () => Effect.succeed(undefined),
    };
    const store = s3BaseSnapshotStore(fake as never, "bucket");
    const file = join(makeScratch(), "f.bin");
    writeFileSync(file, "12345");
    await expect(store.putFile("base-snapshots/v1/x.bin", file, { timeoutMs: 20 })).rejects.toMatchObject({ reason: "timeout" });
    // The body stream fails with it (its error event comes on a later tick), which fails the SDK's request.
    await new Promise((r) => setTimeout(r, 10));
    expect(destroyed).toMatchObject({ reason: "timeout" });
  });
});

describe("dedicated base snapshot writer", () => {
  const binFiles = (dir: string) => walkFiles(dir).filter((f) => f.endsWith(".bin"));

  it("a PR run that built a base requests a writer instead of writing: once per window, never when stored", async () => {
    const storeDir = makeScratch();
    const requests: [string, string][] = [];
    const request = async (s: string, by: string) => {
      requests.push([s, by]);
    };
    const run = async (writer: string, send = request) => {
      const memo = newMemo();
      const c = capture();
      try {
        // The PR-run limits would skip an inline write (rss 1 MB, elapsed 0 ms): a request is not held to them.
        memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true, writeMaxRssMb: 1, writeMaxElapsedMs: 0 }, c.log, { tmpDir: memo.scratch }), send);
        await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
        await memo.baseArchives.writePendingSnapshot({ writer, elapsedMs: 700_000 });
        return c.snapshotLines().map((l) => `${l.action}:${l.outcome}:${l.reason ?? ""}`);
      } finally {
        memo.close();
      }
    };
    expect(await run("d-1")).toEqual(["write:requested:"]);
    expect(requests).toEqual([[BASE1, "d-1"]]);
    expect(binFiles(storeDir)).toEqual([]);
    // Another instance in the same window: the request claim holds it back.
    expect(await run("d-2")).toEqual(["skip:skipped:requested"]);
    expect(requests).toHaveLength(1);
    // Once the snapshot is stored nobody asks again.
    (await writeBase1(storeDir)).memo.close();
    expect(await run("d-3")).toEqual(["skip:skipped:present"]);
    expect(requests).toHaveLength(1);
    // A failed invoke is logged and never fails the run.
    const other = makeScratch();
    const failing = async () => {
      throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
    };
    const memo = newMemo();
    const c = capture();
    try {
      memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(other), { write: true }, c.log, { tmpDir: memo.scratch }), failing);
      await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      await expect(memo.baseArchives.writePendingSnapshot({ writer: "d-4", elapsedMs: 0 })).resolves.toBeUndefined();
      expect(c.snapshotLines()).toEqual([expect.objectContaining({ action: "write", outcome: "error", reason: "request:error:AccessDeniedException" })]);
    } finally {
      memo.close();
    }
  });

  it("the writer drops a warm base, builds from nothing, stores the snapshot ignoring the PR-run limits, and lets the base go", async () => {
    const storeDir = makeScratch();
    const memo = newMemo();
    const c = capture();
    try {
      // PR-run limits that would skip every inline write.
      memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { write: true, writeMaxRssMb: 1, writeMaxElapsedMs: 0 }, c.log, { tmpDir: memo.scratch }));
      const files = { [BASE1]: realisticBase(), [BASE2]: { ...realisticBase(), "findings/FND-000040/finding.md": findingRecord("FND-000040") } };
      await loadBase(memo, files, BASE2);
      expect((memo.records as LeanRecordCache).size).toBeGreaterThan(0);
      const { gh } = fakeGitHub(files);
      const times = new StepTimes(() => 0);
      const trees = new HeadTrees(gh, memo.scratch, undefined, times);
      try {
        const outcome = await memo.baseArchives.buildAndWriteSnapshot(trees, BASE1, { policy: trusted().policy, records: memo.records }, { writer: "writer-d-1" });
        expect(outcome).toBe("stored");
        expect(times.noted("advance_outcome")).toBe("full-reload:cold");
        // It let go of the base it built, checkout and all (the record cache keeps its records, as after a release).
        expect(memo.baseArchives.sha).toBeUndefined();
        expect(memo.baseArchives.current()).toBeUndefined();
        expect(binFiles(storeDir)).toHaveLength(1);
        expect(c.snapshotLines().at(-1)).toMatchObject({ action: "write", outcome: "stored", base_sha: BASE1 });
        // Stored now: a second writer stops before building anything.
        c.lines.length = 0;
        expect(await memo.baseArchives.buildAndWriteSnapshot(trees, BASE1, { policy: trusted().policy, records: memo.records }, { writer: "writer-d-2" })).toBe("present");
        expect(c.snapshotLines()).toEqual([expect.objectContaining({ action: "skip", reason: "present" })]);
      } finally {
        trees.cleanup();
      }
    } finally {
      memo.close();
    }
    // The restored snapshot validates like the build: enforce restores it.
    const restored = newMemo();
    try {
      const c2 = capture();
      restored.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { mode: "enforce" }, c2.log));
      await loadBase(restored, { [BASE1]: realisticBase() }, BASE1);
      expect(c2.snapshotLines()).toEqual([expect.objectContaining({ action: "restore", outcome: "restored" })]);
    } finally {
      restored.close();
    }
  });

  it("the writer keeps its own memory limits, and does nothing while writes are off", async () => {
    const storeDir = makeScratch();
    for (const [rssMb, expected] of [[9_500, "skipped"], [8_900, "stored"]] as const) {
      const memo = newMemo();
      const c = capture();
      const s = new BaseSnapshots(settings({ write: true }), localDirBaseSnapshotStore(makeScratch()), CODE, c.log, { random: () => 0, pieceObjects: 500, tmpDir: memo.scratch, rssBytes: () => rssMb * 2 ** 20 });
      memo.baseArchives.useSnapshots(s);
      const { gh } = fakeGitHub({ [BASE1]: realisticBase() });
      const trees = new HeadTrees(gh, memo.scratch);
      try {
        expect(await memo.baseArchives.buildAndWriteSnapshot(trees, BASE1, { policy: trusted().policy, records: memo.records }, { writer: "w" })).toBe(expected);
        if (expected === "skipped") expect(c.snapshotLines().at(-1)).toMatchObject({ action: "skip", reason: "rss", limit_mb: WRITER_LIMITS.maxRssMb });
      } finally {
        trees.cleanup();
        memo.close();
      }
    }
    const memo = newMemo();
    try {
      memo.baseArchives.useSnapshots(snapshots(localDirBaseSnapshotStore(storeDir), { mode: "shadow" }));
      const { gh, downloads } = fakeGitHub({ [BASE1]: realisticBase() });
      const trees = new HeadTrees(gh, memo.scratch);
      expect(await memo.baseArchives.buildAndWriteSnapshot(trees, BASE1, { policy: trusted().policy, records: memo.records }, { writer: "w" })).toBe("write-off");
      expect(downloads).toEqual([]);
      trees.cleanup();
    } finally {
      memo.close();
    }
  });

  it("holds a writer request for its window and the next one, so a base gets at most one writer per 30-60 min", async () => {
    const storeDir = makeScratch();
    const store = localDirBaseSnapshotStore(storeDir);
    let now = 100 * WRITER_REQUEST_WINDOW_MS + WRITER_REQUEST_WINDOW_MS - 60_000;
    const c = capture();
    const s = new BaseSnapshots(settings({ write: true }), store, CODE, c.log, { random: () => 0, wallClock: () => now });
    let sent = 0;
    const send = async () => {
      sent++;
    };
    const parts = partsFor(BASE1);
    expect(await s.requestWrite(parts, send)).toBe("requested");
    // Two minutes later the window has turned over: the last one's request still holds.
    now += 2 * 60_000;
    expect(await s.requestWrite(parts, send)).toBe("skipped");
    expect(c.snapshotLines().at(-1)).toMatchObject({ action: "skip", reason: "requested" });
    // Once neither this window nor the one before holds a request, a writer may be asked for again.
    now += WRITER_REQUEST_WINDOW_MS;
    expect(await s.requestWrite(parts, send)).toBe("requested");
    expect(sent).toBe(2);
    // The write claims keep their 10-minute names.
    expect(claimMarkerKey("k", 5 * WRITE_CLAIM_WINDOW_MS + 1)).toBe("k.claim-5");
  });

  it("checks in during the graph walk, so a write can stop before the walk's side tables fill memory", () => {
    const roots = [Array.from({ length: 3 * WALK_CHECK_EVERY }, (_, i) => ({ i }))];
    let calls = 0;
    surveyGraph(roots, { root: "/nowhere", digest: false, collect: false, checkpoint: () => void calls++ });
    expect(calls).toBeGreaterThanOrEqual(5);
    let visited = 0;
    expect(() => surveyGraph(roots, {
      root: "/nowhere",
      digest: false,
      collect: true,
      checkpoint: () => {
        if (++visited === 2) throw new Error("over the limit");
      },
    })).toThrow("over the limit");
  });

  it("parses only full SHAs, and the handler routes writer events without touching GitHub", async () => {
    expect(isBaseSnapshotWriteRequest({ kind: BASE_SNAPSHOT_WRITE_KIND })).toBe(true);
    expect(isBaseSnapshotWriteRequest({ kind: "pull_request.opened" })).toBe(false);
    expect(parseBaseSnapshotWriteRequest({ kind: BASE_SNAPSHOT_WRITE_KIND, base_sha: BASE1, requested_by: "d/1 x" })).toEqual({ sha: BASE1, requestedBy: "d-1-x" });
    expect(parseBaseSnapshotWriteRequest({ kind: BASE_SNAPSHOT_WRITE_KIND, base_sha: "main" })).toBeUndefined();
    expect(parseBaseSnapshotWriteRequest({ kind: BASE_SNAPSHOT_WRITE_KIND, base_sha: MERGE1.toUpperCase() })).toBeUndefined();
    const cfg = {
      CONTENT_REPO: REPO,
      TASK_API_BASE: "https://shrincs.review",
      INTERNAL_HMAC_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:000000000000:secret:test",
      BROKER_FUNCTION_NAME: "broker-hygiene",
      AWS_REGION: "us-east-1",
    };
    const calls: string[] = [];
    const ports = {
      secrets: { getString: async () => "k" },
      invoker: { invoke: async <T = unknown>() => (calls.push("invoke"), {} as T), invokeAsync: async () => void calls.push("invokeAsync") },
      fetch: async () => (calls.push("fetch"), new Response("{}", { status: 500 })),
      baseSnapshots: null,
      logger: capture().log,
    };
    const h = makeHygieneHandler(cfg, ports);
    expect(await h({ kind: BASE_SNAPSHOT_WRITE_KIND, base_sha: BASE1, requested_by: "d-1" })).toEqual({ base_snapshot_write: "write-off" });
    expect(await h({ kind: BASE_SNAPSHOT_WRITE_KIND, base_sha: "not-a-sha" })).toEqual({ base_snapshot_write: "bad-request" });
    expect(calls).toEqual([]);
    // The isolated train-verdict function refuses them like any other non-verdict event.
    const verdictOnly = makeHygieneHandler({ ...cfg, TRAIN_VERDICT_ONLY: "true" }, ports);
    await expect(verdictOnly({ kind: BASE_SNAPSHOT_WRITE_KIND, base_sha: BASE1 })).rejects.toThrow("train-verdict-only");
  });
});

describe("base snapshot payload lifetime", () => {
  it("lets the decoded payload be collected as soon as the caller drops it, without an event-loop turn", async () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const memo = newMemo();
    try {
      const { view } = await loadBase(memo, { [BASE1]: realisticBase() }, BASE1);
      const table = (memo.records as LeanRecordCache).exportTable();
      const encoded = encodeGraph({ sha: BASE1, snapshot: view.snapshot!, baseIndex: view.baseIndex!, table, pieceObjects: 97 });
      const file = join(memo.scratch, "snap.bin");
      await writeSnapshotFile(file, bodyFrames(encoded, 64), () => ({
        format: BASE_SNAPSHOT_FORMAT, ...partsFor(BASE1), codec: "gzip", payloadBytes: encoded.stats.payloadBytes,
        batches: encoded.stats.batches, pieces: encoded.stats.batches + 1,
        spoolBytes: encoded.spoolBytes, records: encoded.records, objects: encoded.objects, digest: encoded.digest,
        writer: "t", writtenAt: "2026-12-31T00:00:00Z",
      }), 64);
      // Shadow and enforce drop the payload and collect garbage with no await in between: on Lambda that is a 2.3 GB
      // buffer, so nothing inside the decoder (the pipeline's sink) may keep it alive until the event loop turns.
      // A FinalizationRegistry, not a WeakRef: a WeakRef keeps its target alive until the event loop turns, which is the
      // very thing this test must not allow. Its callback runs later, but only for what the synchronous gc() freed.
      let freed = false;
      const registry = new FinalizationRegistry(() => {
        freed = true;
      });
      const decodeAndDrop = async (): Promise<void> => {
        const spool = new TextSpool(memo.scratch);
        const body = await decodeSnapshotBody(createReadStream(file, { highWaterMark: 100 }), partsFor(BASE1), spool, { deadline: performance.now() + 60_000 });
        registry.register(body.payload!.buffer, "payload");
        body.payload = undefined;
        spool.close();
      };
      await decodeAndDrop();
      gc();
      gc();
      // No gc() after this point: the callback can only report a collection that happened above.
      for (let i = 0; i < 20 && !freed; i++) await new Promise((r) => setImmediate(r));
      expect(freed).toBe(true);
    } finally {
      memo.close();
    }
  });
});
