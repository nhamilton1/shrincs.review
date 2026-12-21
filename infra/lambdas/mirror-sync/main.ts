/**
 * Lambda entrypoint for `mirror-sync` (Node 22, ESM; triggered every 6 hours via EventBridge -> SQS
 * `shrincs-review-mirror-sync-jobs`, or invoked directly on-demand).
 *
 * Responsibilities:
 *  1. Stream the latest `shrincs.review` main tarball from codeload.github.com into `/tmp`, materializing only
 *     `config/mirrors.yaml`, `baseline/`, `governance/`, `policy/`, and `findings/` (tar-bomb bounded).
 *  2. Fetch authoritative designations, reviewer tiers and review-lease dates from the lightweight API routes
 *     (`/api/v1/designations`, `/internal/people`, `/api/v1/leases?include_grace=1`) instead of the full snapshot;
 *     fall back to `GET /api/v1/snapshot` only when a lightweight route is missing (404).
 *  3. Mint per-mirror GitHub App installation tokens via `shrincs-review-broker-mirror` (Protocol F4).
 *  4. Reconcile existing mirror issues (close held/non-accepted issues, refresh drifted severities/bodies, reopen if
 *     re-confirmed) and publish pending `accepted` findings within a rate-limit-safe per-run budget.
 *  5. Persist full per-mirror, per-finding, and per-run tracking state to DynamoDB `STATE_TABLE`.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { loadMirrorsConfig } from "../../../checker/src/mirrors.ts";
import {
  collectAcceptedFindingsFromSnapshot,
  createGitHubMirrorAdapter,
  loadActivePins,
} from "../../mirror-worker/src/runtime.ts";
import { persistMirrorSyncState, type DdbStateClient } from "../../mirror-worker/src/state.ts";
import { runMirrorSyncCycle, type MirrorSyncSummary } from "../../mirror-worker/src/sync.ts";
import { LambdaInvoker } from "../lib/aws/lambda.ts";
import { CachedSecretStore } from "../lib/aws/secrets.ts";
import { makeLogger, readEnv, type Logger } from "../lib/env.ts";
import type { FunctionInvoker, SecretStore } from "../lib/ports.ts";
import { DEFAULT_TAR_LIMITS, extractTarGz } from "../lib/tar.ts";
import { makeAwsDdbStateClient } from "./ddb.ts";
import { fetchMirrorSnapshot } from "./snapshot-source.ts";

export const REQUIRED_ENV = [
  "AWS_REGION",
  "CONTENT_REPO",
  "TASK_API_BASE",
  "SITE_ORIGIN",
  "INTERNAL_HMAC_SECRET_ARN",
  "BROKER_FUNCTION_NAME",
  "STATE_TABLE",
] as const;

export const OPTIONAL_ENV = [
  "MAX_NEW_PER_RUN",
  "MAX_NEW_PER_MIRROR",
  "WRITE_DELAY_MS",
  "GITHUB_CODELOAD_BASE",
] as const;

export interface MirrorSyncLambdaConfig {
  contentRepo: string;
  taskApiBase: string;
  siteOrigin: string;
  internalHmacSecretArn: string;
  brokerFunctionName: string;
  stateTable: string;
  maxNewPerRun: number;
  maxNewPerMirror: number;
  writeDelayMs: number;
  codeloadBase: string;
}

export function configFromEnv(env: Record<string, string | undefined>): MirrorSyncLambdaConfig {
  const e = readEnv(REQUIRED_ENV, OPTIONAL_ENV, env);
  const parsePosInt = (raw: string | undefined, fallback: number): number => {
    if (!raw) return fallback;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    contentRepo: e.CONTENT_REPO,
    taskApiBase: e.TASK_API_BASE.replace(/\/$/, ""),
    siteOrigin: e.SITE_ORIGIN.replace(/\/$/, ""),
    internalHmacSecretArn: e.INTERNAL_HMAC_SECRET_ARN,
    brokerFunctionName: e.BROKER_FUNCTION_NAME,
    stateTable: e.STATE_TABLE,
    maxNewPerRun: parsePosInt(e.MAX_NEW_PER_RUN, 120),
    maxNewPerMirror: parsePosInt(e.MAX_NEW_PER_MIRROR, 30),
    writeDelayMs: parsePosInt(e.WRITE_DELAY_MS, 600),
    codeloadBase: (e.GITHUB_CODELOAD_BASE ?? "https://codeload.github.com").replace(/\/$/, ""),
  };
}

/** True when a repo-relative path is needed to load `config/mirrors.yaml`, active pins, governance, policy, and findings. */
export function shouldExtractMirrorPath(relPath: string): boolean {
  return (
    relPath === "config/mirrors.yaml" ||
    relPath.startsWith("baseline/") ||
    relPath.startsWith("governance/") ||
    relPath.startsWith("policy/") ||
    relPath.startsWith("findings/")
  );
}

export interface MirrorSyncTriggerEvent {
  source?: string;
  action?: string;
  onlyMirrorKeys?: string[];
  maxNewPerRun?: number;
  maxNewPerMirror?: number;
  dryRun?: boolean;
  Records?: Array<{ body?: string }>;
}

function parseTrigger(event: MirrorSyncTriggerEvent | undefined): {
  trigger: string;
  onlyMirrorKeys?: string[];
  maxNewPerRun?: number;
  maxNewPerMirror?: number;
  dryRun?: boolean;
} {
  if (!event) return { trigger: "direct" };
  if (Array.isArray(event.Records) && event.Records.length > 0) {
    try {
      const first = JSON.parse(event.Records[0]?.body ?? "{}") as MirrorSyncTriggerEvent;
      return {
        trigger: first.source ?? "sqs",
        onlyMirrorKeys: first.onlyMirrorKeys,
        maxNewPerRun: first.maxNewPerRun,
        maxNewPerMirror: first.maxNewPerMirror,
        dryRun: first.dryRun,
      };
    } catch {
      return { trigger: "sqs" };
    }
  }
  return {
    trigger: event.source ?? "direct",
    onlyMirrorKeys: event.onlyMirrorKeys,
    maxNewPerRun: event.maxNewPerRun,
    maxNewPerMirror: event.maxNewPerMirror,
    dryRun: event.dryRun,
  };
}

export interface MirrorSyncLambdaDeps {
  invoker: FunctionInvoker;
  secrets: SecretStore;
  ddb: DdbStateClient;
  fetchFn?: typeof fetch;
  log?: Logger;
  now?: () => Date;
  repoRootOverride?: string;
}

interface CachedRepoSlice {
  tarUrl: string;
  etag: string;
  dir: string;
}

/** Warm-container cache of the last extracted content tarball slice, keyed by tarball URL and HTTP ETag. */
let cachedRepoSlice: CachedRepoSlice | undefined;

function isValidCachedSlice(slice: CachedRepoSlice | undefined, tarUrl: string): slice is CachedRepoSlice {
  return Boolean(
    slice &&
    slice.tarUrl === tarUrl &&
    existsSync(slice.dir) &&
    existsSync(join(slice.dir, "config/mirrors.yaml")),
  );
}

/** Clear the warm-container slice cache (and its temp dir) between unit tests. */
export function resetMirrorSyncRepoCacheForTests(): void {
  if (cachedRepoSlice) rmSync(cachedRepoSlice.dir, { recursive: true, force: true });
  cachedRepoSlice = undefined;
}

export interface MirrorRepoSlice {
  dir: string;
  /** True when `dir` is retained in the warm-container cache and must not be removed by the caller. */
  cached: boolean;
  /** True when the request was answered 304 Not Modified and reused the cached slice. */
  reused: boolean;
}

/**
 * Fetch the content tarball into `/tmp` and extract only the mirror-relevant slice. A warm container sends
 * `If-None-Match`; on `304 Not Modified` it reuses the previously extracted directory without downloading or
 * gunzipping (validating required sentinels first). Fresh extractions with an `ETag` replace and clean up the
 * previous cached directory.
 */
export async function fetchMirrorRepoSlice(
  cfg: Pick<MirrorSyncLambdaConfig, "codeloadBase" | "contentRepo">,
  fetchFn: typeof fetch,
  log: Logger,
  runId: string,
): Promise<MirrorRepoSlice> {
  const tarUrl = `${cfg.codeloadBase}/${cfg.contentRepo}/tar.gz/refs/heads/main`;
  const cached = isValidCachedSlice(cachedRepoSlice, tarUrl) ? cachedRepoSlice : undefined;
  const headers: Record<string, string> = { "User-Agent": "shrincs-mirror-sync" };
  if (cached) headers["If-None-Match"] = cached.etag;
  log.info("fetching content tarball", { runId, tarUrl, conditional: Boolean(cached) });
  let tarRes = await fetchFn(tarUrl, { headers });
  if (tarRes.status === 304) {
    if (isValidCachedSlice(cached, tarUrl)) {
      log.info("reused content slice", { runId, etag: cached.etag });
      return { dir: cached.dir, cached: true, reused: true };
    }
    // Cached dir vanished/corrupted mid-request or server sent unexpected 304: refetch unconditionally.
    cachedRepoSlice = undefined;
    tarRes = await fetchFn(tarUrl, { headers: { "User-Agent": "shrincs-mirror-sync" } });
  }
  if (!tarRes.ok || !tarRes.body) {
    throw new Error(`mirror-sync: tarball fetch ${tarUrl} failed (${tarRes.status})`);
  }
  const rootDir = mkdtempSync(join(tmpdir(), "shrincs-mirror-sync-"));
  let promoted = false;
  try {
    const tarStats = await extractTarGz(tarRes.body, rootDir, DEFAULT_TAR_LIMITS, undefined, (abs, data) => {
      const rel = relative(rootDir, abs).replace(/\\/g, "/");
      if (!shouldExtractMirrorPath(rel)) return;
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, data);
    });
    log.info("extracted content slice", { runId, files: tarStats.files, bytes: tarStats.bytes });
    const etag = tarRes.headers.get("etag");
    const previous = cachedRepoSlice;
    const hasSentinel = existsSync(join(rootDir, "config/mirrors.yaml"));
    if (etag && hasSentinel) {
      cachedRepoSlice = { tarUrl, etag, dir: rootDir };
      promoted = true;
      if (previous && previous.dir !== rootDir && existsSync(previous.dir)) {
        try {
          rmSync(previous.dir, { recursive: true, force: true });
        } catch {
          // best-effort cleanup of replaced temp dir; never fail or delete the newly promoted slice
        }
      }
      return { dir: rootDir, cached: true, reused: false };
    }
    // Without an ETag (or missing sentinel) the slice cannot be cached: drop any stale cached dir and let caller clean this one.
    cachedRepoSlice = undefined;
    if (previous && previous.dir !== rootDir && existsSync(previous.dir)) {
      try {
        rmSync(previous.dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
    return { dir: rootDir, cached: false, reused: false };
  } catch (err) {
    if (!promoted) rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }
}

/** The broker failure carries the real GitHub error only in its payload; keep it in the per-mirror message. */
export function describeBrokerTokenError(mirrorRepo: string, err: unknown): Error {
  const base = err instanceof Error ? err.message : String(err);
  const payload = err && typeof err === "object" && "payload" in err ? (err as { payload?: unknown }).payload : undefined;
  const detail =
    payload && typeof payload === "object" && typeof (payload as { errorMessage?: unknown }).errorMessage === "string"
      ? (payload as { errorMessage: string }).errorMessage.trim()
      : "";
  const suffix = detail && !base.includes(detail) ? `${base}: ${detail}` : base;
  return new Error(`mirror-sync: broker token mint failed for ${mirrorRepo}: ${suffix}`);
}

/** One structured error record with every failed mirror so partial runs are visible even though the Lambda succeeds. */
export function logMirrorSyncErrors(
  log: Logger,
  runId: string,
  trigger: string,
  summary: Pick<MirrorSyncSummary, "errors">,
): void {
  if (summary.errors.length === 0) return;
  log.error("ALERT mirror-sync-errors", {
    runId,
    trigger,
    errorCount: summary.errors.length,
    errors: summary.errors.map((e) => ({
      mirrorKey: e.mirrorKey,
      mirrorRepo: e.mirrorRepo,
      message: e.message.slice(0, 500),
    })),
  });
}

export async function runMirrorSyncLambda(
  cfg: MirrorSyncLambdaConfig,
  event: MirrorSyncTriggerEvent | undefined,
  deps: MirrorSyncLambdaDeps,
): Promise<{ runId: string; summary: MirrorSyncSummary; findingItemsWritten: number }> {
  const fetchFn = deps.fetchFn ?? fetch;
  const log = deps.log ?? makeLogger({ lambda: "mirror-sync" });
  const nowFn = deps.now ?? (() => new Date());
  const parsed = parseTrigger(event);
  const runId = randomUUID().slice(0, 12);
  const startedAt = nowFn().toISOString();

  let tmpDir: string | null = null;
  try {
    let repoRoot = deps.repoRootOverride;
    if (!repoRoot) {
      const slice = await fetchMirrorRepoSlice(cfg, fetchFn, log, runId);
      if (!slice.cached) tmpDir = slice.dir;
      repoRoot = slice.dir;
    }

    const mirrorsCfg = loadMirrorsConfig(repoRoot);
    if (!mirrorsCfg) throw new Error("mirror-sync: config/mirrors.yaml not found in content repo");
    const pinsByKey = loadActivePins(repoRoot);

    const { snapshot, source: snapshotSource } = await fetchMirrorSnapshot(cfg, { fetchFn, secrets: deps.secrets, log }, runId);

    const acceptedFindings = collectAcceptedFindingsFromSnapshot(repoRoot, mirrorsCfg, snapshot);
    const internalHmacSecret = await deps.secrets.getString(cfg.internalHmacSecretArn);

    const tokenCache = new Map<string, string>();
    const getToken = async (mirrorRepo: string): Promise<string> => {
      const cached = tokenCache.get(mirrorRepo);
      if (cached) return cached;
      let minted: { token?: string } | undefined;
      try {
        minted = await deps.invoker.invoke<{ token?: string }>(cfg.brokerFunctionName, {
          action: "token",
          repo: mirrorRepo,
        });
      } catch (err) {
        throw describeBrokerTokenError(mirrorRepo, err);
      }
      if (!minted?.token) throw new Error(`mirror-sync: broker minted no token for ${mirrorRepo}`);
      tokenCache.set(mirrorRepo, minted.token);
      return minted.token;
    };

    const github = createGitHubMirrorAdapter({ getToken, fetchFn });
    const summary = await runMirrorSyncCycle(
      {
        config: mirrorsCfg,
        pinsByKey,
        acceptedFindings,
        siteOrigin: cfg.siteOrigin,
        apiBase: cfg.taskApiBase,
        internalHmacSecret,
        reconcile: true,
        continueOnMirrorError: true,
        maxNewPerRun: parsed.maxNewPerRun ?? cfg.maxNewPerRun,
        maxNewPerMirror: parsed.maxNewPerMirror ?? cfg.maxNewPerMirror,
        writeDelayMs: cfg.writeDelayMs,
        onlyMirrorKeys: parsed.onlyMirrorKeys,
        dryRun: parsed.dryRun,
      },
      { github, fetch: fetchFn, now: nowFn },
    );

    const finishedAt = nowFn().toISOString();
    let findingItemsWritten = 0;
    if (!parsed.dryRun) {
      const persisted = await persistMirrorSyncState(deps.ddb, cfg.stateTable, {
        runId,
        trigger: parsed.trigger,
        startedAt,
        finishedAt,
        summary,
      });
      findingItemsWritten = persisted.findingItemsWritten;
    }

    log.info("mirror-sync complete", {
      runId,
      trigger: parsed.trigger,
      snapshotSource,
      mirrorsProcessed: summary.mirrorsProcessed,
      published: summary.published.length,
      reconciledClosed: summary.reconciledClosed.length,
      reconciledReopened: summary.reconciledReopened.length,
      reconciledUpdated: summary.reconciledUpdated.length,
      pending: summary.pending.length,
      blockedByLint: summary.blockedByLint.length,
      rateLimited: summary.rateLimited,
      errors: summary.errors.length,
      findingItemsWritten,
    });
    logMirrorSyncErrors(log, runId, parsed.trigger, summary);

    return { runId, summary, findingItemsWritten };
  } finally {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }
}

let cachedDeps: { cfg: MirrorSyncLambdaConfig; deps: MirrorSyncLambdaDeps } | undefined;

export async function handler(event: MirrorSyncTriggerEvent): Promise<{ batchItemFailures: [] }> {
  if (!cachedDeps) {
    const cfg = configFromEnv(process.env);
    cachedDeps = {
      cfg,
      deps: {
        invoker: new LambdaInvoker(),
        secrets: new CachedSecretStore(),
        ddb: makeAwsDdbStateClient(new DynamoDBClient({})),
      },
    };
  }
  await runMirrorSyncLambda(cachedDeps.cfg, event, cachedDeps.deps);
  // Always ack SQS batch: per-mirror errors & rate limits are persisted in DynamoDB and retried on the next 6h cycle.
  return { batchItemFailures: [] };
}
