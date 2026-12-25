// Host helper for the API host, bundled into app/hostctl.js and run by the shipped Bun binary from systemd units: what has to talk to AWS.
//   hostctl fetch-secrets --out /run/shrincs/api-secrets.env   (shrincs-api.service ExecStartPre)
//   hostctl snapshot                                          (shrincs-snapshot.service, every 15 min)
//   hostctl export                                            (shrincs-export.service, every 15 min)
// `export` lets the API's own program write the files (`bin/shrincs-api ctl export`) and uploads them. The operator commands are
// `shrincs-api ctl` too (shrincs-admin). Nothing here knows the API's rules or tables.
// Configuration comes from /etc/shrincs/api.env (see infra/host/README.md).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress } from "node:zlib";
import * as Effect from "effect/Effect";
import { getCredentials, getSecretValue, proxyFor, realFetch, s3DeleteBatch, s3ListDirect, s3ObjectUrl, s3Put, type AwsCtx, type Fetch, type PutOptions, type S3Listed } from "./aws.ts";
import { REQUIRED_SECRETS, parseSecretArns, renderSecretsEnv } from "./envfile.ts";
import { sign } from "./sigv4.ts";

type Env = Record<string, string | undefined>;

function req(env: Env, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`missing ${k} in the environment (/etc/shrincs/api.env)`);
  return v;
}

async function aws(env: Env, f: Fetch): Promise<AwsCtx> {
  return { fetch: f, region: req(env, "AWS_REGION"), credentials: await getCredentials(f, env) };
}

// ---- secrets -------------------------------------------------------------------------------------------

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Backoff before attempt n+1 (n >= 1): 2 s, 4 s, 8 s, ... capped at 30 s. */
export const secretsBackoffMs = (n: number): number => Math.min(30_000, 2_000 * 2 ** (n - 1));

export async function fetchSecrets(env: Env, f: Fetch, out: string, sleep: Sleep = realSleep, log: (s: string) => void = (s) => console.error(s)): Promise<string[]> {
  const pairs = parseSecretArns(env.SECRET_ARNS);
  const names = pairs.map(([n]) => n);
  const missing = REQUIRED_SECRETS.filter((r) => !names.includes(r));
  if (missing.length) throw new Error(`SECRET_ARNS lacks ${missing.join(", ")}`);
  const resolvedOut = resolve(out);
  if (!resolvedOut.startsWith("/run/") && !resolvedOut.startsWith("/dev/shm/") && env.SHRINCS_ALLOW_DISK_SECRETS !== "1") {
    throw new Error(`refusing to write secrets outside tmpfs (/run, /dev/shm): ${out}`);
  }
  // On first boot the egress proxy (or IMDS credentials) may not be ready yet: retry with backoff.
  const attempts = Number(env.SECRETS_FETCH_ATTEMPTS ?? 8);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 20) throw new Error("SECRETS_FETCH_ATTEMPTS must be 1..20");
  const fetchBatch = Effect.tryPromise({
    try: async () => {
      const a = await aws(env, f);
      const values: [string, string][] = [];
      for (const [name, arn] of pairs) values.push([name, (await getSecretValue(a, arn)).trim()]);
      return values;
    },
    catch: (cause) => cause as Error,
  });
  // Even a zero-delay Schedule yields another turn. Only the injected sleep should delay retries.
  const values = await Effect.runPromise(Effect.gen(function* () {
    let batch = yield* Effect.result(fetchBatch);
    for (let n = 1; n < attempts && batch._tag === "Failure"; n++) {
      const ms = secretsBackoffMs(n);
      const error = batch.failure;
      yield* Effect.tryPromise({
        try: () => {
          log(`hostctl: fetch-secrets attempt ${n}/${attempts} failed (${error.message}); retrying in ${ms / 1000}s`);
          return sleep(ms);
        },
        catch: (cause) => cause,
      });
      batch = yield* Effect.result(fetchBatch);
    }
    if (batch._tag === "Failure") return yield* Effect.fail(new Error(`fetch-secrets failed after ${attempts} attempts: ${batch.failure.message}`));
    return batch.success;
  }));
  const text = renderSecretsEnv(values);
  mkdirSync(dirname(resolvedOut), { recursive: true, mode: 0o700 });
  const tmp = `${resolvedOut}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, resolvedOut);
  return names;
}

// ---- snapshot ------------------------------------------------------------------------------------------

export function snapshotKey(now: Date): string {
  const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return `backups/web-snapshots/${iso.slice(0, 4)}/${iso.slice(4, 6)}/${iso.slice(6, 8)}/api-${iso}.sqlite.zst`;
}

/** Retain-until for the Governance lock: lockDays plus one hour of margin over the bucket policy minimum. */
export function retainUntil(now: Date, lockDays: number): Date {
  return new Date(now.getTime() + lockDays * 86_400_000 + 3_600_000);
}

const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
const SNAPSHOT_TMP_FILE = /^snapshot-.*\.sqlite(?:-(?:journal|wal|shm)|\.zst)?$/;

function removeUncompressedSnapshotFiles(tmpPath: string): void {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    rmSync(`${tmpPath}${suffix}`, { force: true });
  }
}

function removeSnapshotFiles(tmpPath: string): void {
  removeUncompressedSnapshotFiles(tmpPath);
  rmSync(`${tmpPath}.zst`, { force: true });
}

/** Sweep leftover snapshot scratch files from prior OOM-killed or failed runs. */
export function cleanSnapshotTmp(tmpDir: string): number {
  if (!existsSync(tmpDir)) return 0;
  let removed = 0;
  for (const name of readdirSync(tmpDir)) {
    if (SNAPSHOT_TMP_FILE.test(name)) {
      rmSync(join(tmpDir, name), { force: true });
      removed++;
    }
  }
  return removed;
}

export interface CompressedSnapshot {
  zstPath: string;
  bytes: number;
  md5Base64: string;
  sha256Hex: string;
}

/** Stream-compress `srcPath` with zstd directly to `dstPath` in O(1) memory while computing MD5 and SHA-256. */
export async function compressFileZstd(srcPath: string, dstPath: string): Promise<CompressedSnapshot> {
  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      md5.update(chunk);
      sha256.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(createReadStream(srcPath), createZstdCompress(), meter, createWriteStream(dstPath, { mode: 0o600 }));
  return {
    zstPath: dstPath,
    bytes,
    md5Base64: md5.digest("base64"),
    sha256Hex: sha256.digest("hex"),
  };
}

/** `VACUUM INTO` an atomic copy, check it, stream-compress to `<tmpPath>.zst`, and remove the uncompressed copy. */
export async function makeSnapshotFile(dbPath: string, tmpPath: string): Promise<CompressedSnapshot> {
  if (!SAFE_PATH.test(tmpPath)) throw new Error(`unsafe snapshot path ${tmpPath}`);
  removeSnapshotFiles(tmpPath);
  mkdirSync(dirname(tmpPath), { recursive: true });
  const zstPath = `${tmpPath}.zst`;
  try {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec(`VACUUM INTO '${tmpPath}'`);
    } finally {
      db.close();
    }
    const check = new DatabaseSync(tmpPath, { readOnly: true });
    try {
      const r = check.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
      if (!r || Object.values(r)[0] !== "ok") throw new Error(`snapshot integrity_check failed: ${JSON.stringify(r)}`);
    } finally {
      check.close();
    }
    return await compressFileZstd(tmpPath, zstPath);
  } catch (err) {
    rmSync(zstPath, { force: true });
    throw err;
  } finally {
    removeUncompressedSnapshotFiles(tmpPath);
  }
}

/** `VACUUM INTO` an atomic copy, check it, stream-compress with zstd, and always remove scratch files. */
export async function makeSnapshot(dbPath: string, tmpPath: string): Promise<Buffer> {
  const compressed = await makeSnapshotFile(dbPath, tmpPath);
  try {
    return readFileSync(compressed.zstPath);
  } finally {
    rmSync(compressed.zstPath, { force: true });
  }
}

/** Stream a compressed snapshot file directly from disk to S3 with SigV4 and Object Lock headers (O(1) RAM). */
export async function s3PutFile(
  a: AwsCtx,
  env: Env,
  bucket: string,
  key: string,
  compressed: CompressedSnapshot,
  o: PutOptions = {},
  transport: typeof fetch = fetch,
): Promise<void> {
  const url = s3ObjectUrl(bucket, a.region, key);
  const headers: Record<string, string> = {
    "content-type": o.contentType ?? "application/octet-stream",
    "content-length": String(compressed.bytes),
    "content-md5": compressed.md5Base64,
  };
  if (o.cacheControl) headers["cache-control"] = o.cacheControl;
  if (o.lock) {
    headers["x-amz-object-lock-mode"] = o.lock.mode;
    headers["x-amz-object-lock-retain-until-date"] = o.lock.retainUntil.toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  if (o.ifNoneMatch) headers["if-none-match"] = "*";
  const signed = sign({
    method: "PUT",
    url,
    headers,
    payloadHash: compressed.sha256Hex,
    region: a.region,
    service: "s3",
    credentials: a.credentials,
    date: (a.now ?? (() => new Date()))(),
  });
  const proxy = proxyFor(url, env);
  const res = await transport(url, {
    method: "PUT",
    headers: signed,
    body: Readable.toWeb(createReadStream(compressed.zstPath)) as never,
    duplex: "half",
    signal: AbortSignal.timeout(300_000),
    ...(proxy ? { proxy } : {}),
  } as RequestInit);
  if (res.status !== 200) throw new Error(`s3 PUT s3://${bucket}/${key}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
}

export async function snapshot(
  env: Env,
  f: Fetch,
  now = new Date(),
  opts: { streamUpload?: boolean; transport?: typeof fetch } = {},
): Promise<string> {
  const dbPath = req(env, "DB_PATH");
  const bucket = req(env, "BACKUP_BUCKET");
  const lockDays = Number(env.SNAPSHOT_LOCK_DAYS ?? 30);
  if (!Number.isInteger(lockDays) || lockDays < 1) throw new Error("SNAPSHOT_LOCK_DAYS must be a positive integer");
  const tmpDir = join(dirname(dbPath), "tmp");
  cleanSnapshotTmp(tmpDir);
  const compressed = await makeSnapshotFile(dbPath, join(tmpDir, `snapshot-${now.getTime()}.sqlite`));
  const key = snapshotKey(now);
  const putOpts: PutOptions = {
    contentType: "application/zstd",
    lock: { mode: "GOVERNANCE", retainUntil: retainUntil(now, lockDays) },
    ifNoneMatch: true,
  };
  try {
    const a = await aws(env, f);
    if (opts.streamUpload) {
      await s3PutFile(a, env, bucket, key, compressed, putOpts, opts.transport);
    } else {
      await s3Put(a, bucket, key, readFileSync(compressed.zstPath), putOpts);
    }
  } finally {
    rmSync(compressed.zstPath, { force: true });
  }
  return `s3://${bucket}/${key}`;
}

// ---- data export ---------------------------------------------------------------------------------------

/** One entry of `files` in api-manifest.json, as far as the upload needs it. */
export interface ManifestFile {
  path: string;
  sha256: string;
  bytes: number;
}

/** Content-addressed files not uploaded yet (the manifest itself is always uploaded last). */
export function planUploads(files: ManifestFile[], uploaded: Set<string>): ManifestFile[] {
  return files.filter((f) => !uploaded.has(f.path));
}

/** Lets the API write api-manifest.json and its files into `dir`. Its messages go to the journal. */
export type WriteExport = (env: Env, dir: string) => void;
const runExport: WriteExport = (env, dir) => {
  // app/hostctl.js and bin/shrincs-api are of one release, also while another one is being installed.
  const r = spawnSync(join(import.meta.dirname, "..", "bin", "shrincs-api"), ["ctl", "export", "--dir", dir], { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "inherit", "inherit"] });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`shrincs-api ctl export failed (${r.status ?? r.signal})`);
};

/** The files that the manifest names. Their paths become paths in the bucket and on the disk. */
function readManifest(dir: string): ManifestFile[] {
  const { files } = JSON.parse(readFileSync(join(dir, "api-manifest.json"), "utf8")) as { files?: ManifestFile[] };
  if (
    !Array.isArray(files)
    || files.length === 0
    || files.some(
      (f) =>
        !/^api\/[a-z-]+-[0-9a-f]{64}\.json$/.test(f?.path)
        || typeof f?.sha256 !== "string"
        || !/^[0-9a-f]{64}$/.test(f.sha256)
        || typeof f?.bytes !== "number"
        || !Number.isInteger(f.bytes)
        || f.bytes < 0,
    )
  ) {
    throw new Error("api-manifest.json: unexpected files");
  }
  return files;
}

/** Atomic same-directory JSON write (`<path>.tmp.<pid>` + `renameSync`) so crashes never corrupt `.uploaded.json` (#62221). */
function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp.${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

// ---- export garbage collection -------------------------------------------------------------------------
// Content-addressed exports were never deleted: on 2026-12-25 data/api/ held 10,552 objects / 232 GB, growing about
// 40 GB/day (leases-* alone about 300 MB per 15-minute export). An age-only lifecycle rule is unsafe because an unchanged
// kind keeps its old LastModified while the manifest still names it, so the host deletes what no manifest names.

/** Only names the export itself writes; delimiter `/` keeps data/api/merge-train/ (the train's status) out of the listing. */
const EXPORT_KEY = /^data\/api\/[a-z-]+-[0-9a-f]{64}\.json$/;
/** The manifest is cached 60 s and checked every 15 min; an hour covers clients and edges still holding an older one. */
export const EXPORT_GC_GRACE_MS = 3_600_000;
/** Two DeleteObjects batches per 15-minute run: the 2026-12-25 backlog (about 10.5k keys) clears in about 1.5 h. */
export const EXPORT_GC_MAX_DELETES = 2_000;

/**
 * Keys to delete: export files that neither the manifest just published nor the one published before it name,
 * and that were last written more than `graceMs` ago. At most `max` keys, oldest first.
 */
export function planExportGc(listed: S3Listed[], keep: Set<string>, now: Date, graceMs = EXPORT_GC_GRACE_MS, max = EXPORT_GC_MAX_DELETES): string[] {
  return listed
    .filter((o) => EXPORT_KEY.test(o.key) && !keep.has(o.key) && now.getTime() - o.lastModified.getTime() >= graceMs)
    .sort((x, y) => x.lastModified.getTime() - y.lastModified.getTime() || (x.key < y.key ? -1 : 1))
    .slice(0, Math.max(0, max))
    .map((o) => o.key);
}

/** Deletes unreferenced exports in batches of 1000. Nothing is recorded locally, so a failed run is simply retried next time. */
export async function gcExports(a: AwsCtx, bucket: string, keep: Set<string>, now: Date): Promise<{ deleted: number; failed: number }> {
  const doomed = planExportGc(await s3ListDirect(a, bucket, "data/api/"), keep, now);
  let deleted = 0, failed = 0;
  for (let i = 0; i < doomed.length; i += 1000) {
    const batch = doomed.slice(i, i + 1000);
    const errors = await s3DeleteBatch(a, bucket, batch);
    failed += errors.length;
    deleted += batch.length - errors.length;
  }
  return { deleted, failed };
}

export async function exportAndUpload(
  env: Env,
  f: Fetch,
  write: WriteExport = runExport,
  now: () => Date = () => new Date(),
): Promise<{ uploaded: number; manifest: string; gc: { deleted: number; failed: number } | string }> {
  const dir = env.EXPORT_DIR ?? "/var/lib/shrincs/export";
  const bucket = req(env, "SITE_BUCKET");
  write(env, dir);
  const files = readManifest(dir);
  const statePath = join(dir, ".uploaded.json");
  const uploaded = new Set<string>(existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as string[]) : []);
  const a = await aws(env, f);
  const todo = planUploads(files, uploaded);
  const putSegment = (file: ManifestFile) => Effect.tryPromise({
    try: async () => {
      const body = readFileSync(join(dir, file.path));
      if (body.byteLength !== file.bytes) {
        throw new Error(`export integrity mismatch for ${file.path}: expected ${file.bytes} bytes, got ${body.byteLength}`);
      }
      const actualSha = createHash("sha256").update(body).digest("hex");
      if (actualSha !== file.sha256) {
        throw new Error(`export integrity mismatch for ${file.path}: expected sha256 ${file.sha256}, got ${actualSha}`);
      }
      try {
        await s3Put(a, bucket, `data/${file.path}`, body, { contentType: "application/json", cacheControl: "public, max-age=31536000, immutable", ifNoneMatch: true });
      } catch (err) {
        // Immutable content-addressed segments already uploaded return 412 under If-None-Match: *.
        if (err instanceof Error && /HTTP 412\b/.test(err.message)) return;
        throw err;
      }
    },
    catch: (cause) => cause,
  });
  const putManifest = () => Effect.tryPromise({
    try: () => s3Put(a, bucket, "data/api-manifest.json", readFileSync(join(dir, "api-manifest.json")), { contentType: "application/json", cacheControl: "public, max-age=60" }),
    catch: (cause) => cause,
  });
  const checkpoint = (path: string) => Effect.try({
    try: () => {
      uploaded.add(path);
      writeJsonAtomic(statePath, [...uploaded].sort());
    },
    catch: (cause) => cause,
  });
  const segments = Effect.forEach(
    todo,
    (file) => Effect.andThen(putSegment(file), checkpoint(file.path)),
    { concurrency: 1, discard: true },
  );
  await Effect.runPromise(Effect.andThen(segments, putManifest()));
  // Keep only what the current manifest references locally (old status/tasks segments and stale temp files accumulate otherwise).
  const keep = new Set(files.map((x) => x.path));
  for (const n of readdirSync(join(dir, "api"))) if (!keep.has(`api/${n}`)) rmSync(join(dir, "api", n), { force: true });
  writeJsonAtomic(statePath, [...uploaded].filter((p) => keep.has(p)).sort());
  // Remember what each published manifest named: the previous one stays live for clients mid-fetch. Without a record
  // (first run, or a lost export dir) only record, so nothing an unknown earlier manifest named is deleted.
  const publishedPath = join(dir, ".published.json");
  const previous = existsSync(publishedPath) ? (JSON.parse(readFileSync(publishedPath, "utf8")) as string[]) : undefined;
  writeJsonAtomic(publishedPath, [...keep].sort());
  let gc: { deleted: number; failed: number } | string = "skipped (no previous manifest recorded)";
  if (previous) {
    const live = new Set([...keep, ...previous].map((p) => `data/${p}`));
    // The export is already published; a GC failure (e.g. the role lacks the delete right yet) must not fail the unit.
    try {
      gc = await gcExports(a, bucket, live, now());
    } catch (err) {
      gc = `failed: ${(err as Error).message}`;
    }
  }
  return { uploaded: todo.length, manifest: `s3://${bucket}/data/api-manifest.json`, gc };
}

// ---- CLI -----------------------------------------------------------------------------------------------

export async function main(argv: string[], env: Env = process.env): Promise<void> {
  const f = realFetch(env);
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "fetch-secrets": {
      const i = rest.indexOf("--out");
      const out = i >= 0 ? rest[i + 1] : "/run/shrincs/api-secrets.env";
      if (!out) throw new Error("--out needs a path");
      const names = await fetchSecrets(env, f, out);
      console.log(`wrote ${names.length} secrets (${names.join(", ")}) to ${out}`);
      return;
    }
    case "snapshot":
      console.log(`snapshot uploaded to ${await snapshot(env, f, new Date(), { streamUpload: true })}`);
      return;
    case "export": {
      const r = await exportAndUpload(env, f);
      const gc = typeof r.gc === "string" ? r.gc : `${r.gc.deleted} deleted, ${r.gc.failed} failed`;
      console.log(`export: ${r.uploaded} new files, manifest ${r.manifest}, gc ${gc}`);
      return;
    }
    default:
      throw new Error("usage: hostctl fetch-secrets [--out <path>] | snapshot | export");
  }
}

if (process.argv[1] && /hostctl\.(js|ts)$/.test(process.argv[1])) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(`hostctl: ${(e as Error).message}`);
    process.exit(1);
  });
}
