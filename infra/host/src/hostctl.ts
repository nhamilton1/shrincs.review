// Host helper for the API host, bundled into app/hostctl.js and run by the shipped Bun binary from systemd units:
//   hostctl fetch-secrets --out /run/shrincs/api-secrets.env   (shrincs-api.service ExecStartPre)
//   hostctl snapshot                                          (shrincs-snapshot.service, every 15 min)
//   hostctl export                                            (shrincs-export.service, every 15 min)
//   hostctl control <action> --reason <text> [key=value ...]  operator controls over AWS SSM (ADR 0030)
//   hostctl controls                                          the controls listing (private; prints JSON)
//   hostctl auto-review status|backfill|retry|confirm|clear          automatic AI review (ADR 0035)
// Configuration comes from /etc/shrincs/api.env (see infra/host/README.md).
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import * as Effect from "effect/Effect";
import { defaultConfig, makeCtx } from "../../../api/src/context.ts";
import type { GitHubClient } from "../../../api/src/github.ts";
import { openDb } from "../../../api/src/db.ts";
import { exportData, type ManifestFile } from "../../../api/src/snapshot.ts";
import { listControls, operatorControl, OPERATOR_ACTOR_RE } from "../../../api/src/ops.ts";
import { randomUUID } from "node:crypto";
import { systemClock } from "../../../api/src/util.ts";
import { bootContentRoot } from "../../../api/src/contentsync.ts";
import { autoReviewEnabled, autoReviewStatus, backfill, clearDesignation, confirmDesignation, proverVerified, retryFailed } from "../../../api/src/autoreview.ts";
import { loadRepo } from "../../../checker/src/loader.ts";
import { getCredentials, getSecretValue, realFetch, s3Put, type AwsCtx, type Fetch } from "./aws.ts";
import { REQUIRED_SECRETS, parseSecretArns, renderSecretsEnv } from "./envfile.ts";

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
  if (!out.startsWith("/run/") && !out.startsWith("/dev/shm/") && env.SHRINCS_ALLOW_DISK_SECRETS !== "1") {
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
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  const tmp = `${out}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, out);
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

/** `VACUUM INTO` an atomic copy, check it, return the zstd-compressed bytes. */
export function makeSnapshot(dbPath: string, tmpPath: string): Buffer {
  if (!SAFE_PATH.test(tmpPath)) throw new Error(`unsafe snapshot path ${tmpPath}`);
  rmSync(tmpPath, { force: true });
  mkdirSync(dirname(tmpPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`VACUUM INTO '${tmpPath}'`);
  } finally {
    db.close();
  }
  try {
    const check = new DatabaseSync(tmpPath, { readOnly: true });
    try {
      const r = check.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
      if (!r || Object.values(r)[0] !== "ok") throw new Error(`snapshot integrity_check failed: ${JSON.stringify(r)}`);
    } finally {
      check.close();
    }
    return zstdCompressSync(readFileSync(tmpPath));
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

export async function snapshot(env: Env, f: Fetch, now = new Date()): Promise<string> {
  const dbPath = req(env, "DB_PATH");
  const bucket = req(env, "BACKUP_BUCKET");
  const lockDays = Number(env.SNAPSHOT_LOCK_DAYS ?? 30);
  if (!Number.isInteger(lockDays) || lockDays < 1) throw new Error("SNAPSHOT_LOCK_DAYS must be a positive integer");
  const body = makeSnapshot(dbPath, join(dirname(dbPath), "tmp", `snapshot-${now.getTime()}.sqlite`));
  const key = snapshotKey(now);
  await s3Put(await aws(env, f), bucket, key, body, {
    contentType: "application/zstd", lock: { mode: "GOVERNANCE", retainUntil: retainUntil(now, lockDays) }, ifNoneMatch: true,
  });
  return `s3://${bucket}/${key}`;
}

// ---- data export ---------------------------------------------------------------------------------------

/** Content-addressed files not uploaded yet (the manifest itself is always uploaded last). */
export function planUploads(files: ManifestFile[], uploaded: Set<string>): ManifestFile[] {
  return files.filter((f) => !uploaded.has(f.path));
}

export function exportCtx(env: Env) {
  // The newer of the release content and the content synced from main (ADR 0031), as the API itself boots.
  const contentRoot = env.CONTENT_SYNC === "0" ? req(env, "CONTENT_ROOT") : bootContentRoot(req(env, "CONTENT_ROOT"), env.CONTENT_STATE_DIR ?? "/var/lib/shrincs/content").root;
  const project = JSON.parse(readFileSync(join(contentRoot, "config", "project.json"), "utf8")) as { siteOrigin: string; apiBase: string; protocolVersion: string; contentRepo: string; minisignPubkey?: string | null };
  const siteOrigin = env.SITE_ORIGIN ?? project.siteOrigin;
  const config = defaultConfig({
    siteOrigin,
    apiBase: env.API_BASE ?? `${siteOrigin}/api/v1`,
    protocolVersion: env.PROTOCOL_VERSION ?? project.protocolVersion,
    contentRepo: env.CONTENT_REPO ?? project.contentRepo,
    jobQuotaPerDay: Number(env.JOB_QUOTA_PER_DAY ?? 5),
    minisignPubkey: env.MINISIGN_PUBKEY ?? project.minisignPubkey ?? null,
  });
  // Export and the operator controls never use GitHub or the API secrets.
  const unused = "export-does-not-use-secrets";
  return makeCtx({
    db: openDb(req(env, "DB_PATH")), clock: systemClock, github: {} as GitHubClient, repoRoot: contentRoot, config,
    secrets: { internalHmacKey: unused, addressHashKey: unused, botRequestKey: unused },
    // Operator commands re-settle the ledger. They must apply the same review gate as the API they run beside.
    autoReviewGate: autoReviewEnabled(env) !== null,
  });
}

export async function exportAndUpload(env: Env, f: Fetch): Promise<{ uploaded: number; manifest: string }> {
  const dir = env.EXPORT_DIR ?? "/var/lib/shrincs/export";
  const bucket = req(env, "SITE_BUCKET");
  const ctx = exportCtx(env);
  let files: ManifestFile[];
  try {
    files = exportData(ctx, dir).files;
  } finally {
    ctx.db.close();
  }
  const statePath = join(dir, ".uploaded.json");
  const uploaded = new Set<string>(existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as string[]) : []);
  const a = await aws(env, f);
  const todo = planUploads(files, uploaded);
  const put = (path: string, cacheControl: string) => Effect.tryPromise({
    try: () => s3Put(a, bucket, `data/${path}`, readFileSync(join(dir, path)), { contentType: "application/json", cacheControl }),
    catch: (cause) => cause,
  });
  const checkpoint = (path: string) => Effect.try({
    try: () => {
      uploaded.add(path);
      writeFileSync(statePath, JSON.stringify([...uploaded].sort()));
    },
    catch: (cause) => cause,
  });
  const segments = Effect.forEach(
    todo,
    ({ path }) => Effect.andThen(put(path, "public, max-age=31536000, immutable"), checkpoint(path)),
    { concurrency: 1, discard: true },
  );
  await Effect.runPromise(Effect.andThen(segments, put("api-manifest.json", "public, max-age=60")));
  // Keep only what the current manifest references locally (old status/tasks segments accumulate otherwise).
  const keep = new Set(files.map((x) => x.path));
  for (const n of readdirSync(join(dir, "api"))) if (!keep.has(`api/${n}`)) rmSync(join(dir, "api", n), { force: true });
  writeFileSync(statePath, JSON.stringify([...uploaded].filter((p) => keep.has(p)).sort()));
  return { uploaded: todo.length, manifest: `s3://${bucket}/data/api-manifest.json` };
}

// ---- operator controls (ADR 0030) ----------------------------------------------------------------------

/**
 * Parse `control <action> --reason <text> [--operator <name>] [--body <json>] [key=value ...]` into the same body as
 * POST /api/v1/admin/control. A value that parses as JSON (numbers, arrays, true/false) is used as such; anything else
 * is a string. `--body` gives the whole body as JSON; flags and pairs override its fields.
 */
export function parseControlArgs(args: string[]): { actor: string; body: Record<string, unknown> } {
  let body: Record<string, unknown> = {};
  let actor = "operator:ssm";
  const pairs: [string, unknown][] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const next = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--reason") pairs.push(["reason", next()]);
    else if (a === "--operator") actor = `operator:${next()}`;
    else if (a === "--body") {
      const parsed = JSON.parse(next()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--body must be a JSON object");
      body = parsed as Record<string, unknown>;
    } else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else if (a.includes("=")) {
      const k = a.slice(0, a.indexOf("="));
      const raw = a.slice(a.indexOf("=") + 1);
      if (!/^[a-z_]+$/.test(k)) throw new Error(`bad key ${k}`);
      let v: unknown = raw;
      try {
        v = JSON.parse(raw);
      } catch {
        // a plain string
      }
      pairs.push([k, v]);
    } else if (body.action === undefined && !pairs.some(([k]) => k === "action")) pairs.push(["action", a]);
    else throw new Error(`unexpected argument ${a}`);
  }
  for (const [k, v] of pairs) body[k] = v;
  if (!OPERATOR_ACTOR_RE.test(actor)) throw new Error("--operator: lower-case letters, digits and dashes");
  return { actor, body };
}

export function runControl(env: Env, args: string[]): Record<string, unknown> {
  const { actor, body } = parseControlArgs(args);
  const ctx = exportCtx(env);
  try {
    return operatorControl(ctx, actor, body, `op-${randomUUID()}`);
  } finally {
    ctx.db.close();
  }
}

export function runControls(env: Env): Record<string, unknown> {
  const ctx = exportCtx(env);
  try {
    return listControls(ctx);
  } finally {
    ctx.db.close();
  }
}

// ---- automatic AI review (ADR 0035) --------------------------------------------------------------------

/**
 * `auto-review status | backfill [--kind finding|object] [--dry-run] | retry [--object <ID>] [--dry-run] | confirm <ID> --reason <text> | clear <ID> --reason <text>
 *  | prover-verified <FND> --evidence <text>` (prover rule: a compiling proof development the verifier agrees is valid)
 * [--operator <name>]. Writes go to the API DB directly (the API's 30 s sweep dispatches queued jobs).
 */
export function runAutoReview(env: Env, args: string[]): Record<string, unknown> {
  const [sub, ...rest] = args;
  const flag = (n: string) => {
    const i = rest.indexOf(n);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const operator = flag("--operator");
  if (operator !== undefined && !/^[a-z0-9][a-z0-9-]{0,38}$/.test(operator)) throw new Error("--operator must be a short lowercase name");
  const actor = `operator:${operator ?? "ssm"}`;
  const ctx = exportCtx(env);
  try {
    ctx.repo = loadRepo(ctx.repoRoot);
    const rid = `op-${randomUUID()}`;
    switch (sub) {
      case "status":
        return autoReviewStatus(ctx, env);
      case "retry": {
        const object = flag("--object");
        if (rest.includes("--object") && (!object || object.startsWith("--"))) throw new Error("--object <ID>");
        return retryFailed(ctx, { ...(object ? { object } : {}), dryRun: rest.includes("--dry-run") }, actor, rid);
      }
      case "backfill": {
        const kind = flag("--kind");
        if (kind !== undefined && kind !== "finding" && kind !== "object") throw new Error("--kind must be finding or object");
        return backfill(ctx, { ...(kind ? { kind } : {}), dryRun: rest.includes("--dry-run") }, actor, rid);
      }
      case "confirm":
      case "clear": {
        const id = rest[0];
        const reason = flag("--reason");
        if (!id || id.startsWith("--")) throw new Error(`auto-review ${sub} <ID> --reason <text>`);
        if (!reason) throw new Error("--reason is required");
        return sub === "confirm" ? confirmDesignation(ctx, id, actor, reason, rid) : clearDesignation(ctx, id, actor, reason, rid);
      }
      case "prover-verified": {
        const id = rest[0];
        const evidence = flag("--evidence");
        if (!id || id.startsWith("--")) throw new Error("auto-review prover-verified <FND-…> --evidence <text>");
        if (!evidence) throw new Error("--evidence is required (proof development, compiling CI run, verifier verdict)");
        return proverVerified(ctx, id, actor, evidence, rid);
      }
      default:
        throw new Error("usage: hostctl auto-review status | backfill [--kind finding|object] [--dry-run] | retry [--object <ID>] [--dry-run] | confirm <ID> --reason <text> | clear <ID> --reason <text> | prover-verified <FND> --evidence <text>");
    }
  } finally {
    ctx.db.close();
  }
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
      console.log(`snapshot uploaded to ${await snapshot(env, f)}`);
      return;
    case "export": {
      const r = await exportAndUpload(env, f);
      console.log(`export: ${r.uploaded} new files, manifest ${r.manifest}`);
      return;
    }
    case "control":
      console.log(JSON.stringify(runControl(env, rest), null, 2));
      return;
    case "controls":
      console.log(JSON.stringify(runControls(env), null, 2));
      return;
    case "auto-review":
      console.log(JSON.stringify(runAutoReview(env, rest), null, 2));
      return;
    default:
      throw new Error("usage: hostctl fetch-secrets [--out <path>] | snapshot | export | control <action> --reason <text> [key=value ...] | controls");
  }
}

if (process.argv[1] && /hostctl\.(js|ts)$/.test(process.argv[1])) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(`hostctl: ${(e as Error).message}`);
    process.exit(1);
  });
}
