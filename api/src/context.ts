import type { MinisignKey } from "@shrincs/checker";
import { loadGovernance, loadPolicy, type GovernanceRoster, type Policy, type RecordCache, type RepoContent } from "@shrincs/checker";
import type { Console, Layer } from "effect";
import type { SqlClient } from "effect/sql";
import type { ApiLoad } from "./api-load.ts";
import type { Db } from "./db.ts";
import type { SearchIndex } from "./mcp/search-index.ts";
import type { ReadWorker } from "./read-workers.ts";
import type { GitHubClient } from "./github.ts";
import type { IssueFiler } from "./bugreport.ts";
import type { AutoReviewRuntime } from "./autoreview.ts";
import type { PullReader } from "./pr-reconcile.ts";
import type { Clock } from "./util.ts";

export interface ApiConfig {
  siteOrigin: string;
  apiBase: string;
  protocolVersion: string;
  contentRepo: string;
  /** File name of the eligibility exception issue form in .github/ISSUE_TEMPLATE/ (ADR 0019). */
  exceptionTemplate: string;
  /** Isolated-runner jobs per identity per UTC day (ADR 4006). */
  jobQuotaPerDay: number;
  /** Maintainer browser sign-in freshness for admin mutations (01 §6.1). */
  maintainerFreshMinutes: number;
  /** Lifetime of an orchestrator per-run credential. */
  orchestratorRunMinutes: number;
  minisignPubkey: string | null;
  /** Protocol signing keys from protocol/signing-keys.json (ADR 0028); minisignPubkey is added if missing. */
  minisignKeys: MinisignKey[];
  /** Serve POST /api/v1/admin/control and GET /api/v1/admin/controls over HTTP (ADR 0030). Default off: the operator
   *  uses `hostctl control` / `hostctl controls` on the API host (over AWS SSM). Env ADMIN_HTTP_CONTROLS=1 enables. */
  adminHttpControls: boolean;
}

export interface ApiSecrets {
  /** Shared HMAC key for /internal/* (03 §2.3 A). */
  internalHmacKey: string;
  /** Key for keyed hashes of source addresses (REQ-1318). */
  addressHashKey: string;
  /** Key signing requests queued for the bot (accept-answer, REQ-1005). */
  botRequestKey: string;
}

export interface Deps {
  db: Db;
  clock: Clock;
  github: GitHubClient;
  repoRoot: string;
  config: ApiConfig;
  secrets: ApiSecrets;
  /** Random source in [0,1) for dispatch choice and jitter; injectable for tests. */
  random?: () => number;
  /** Override policy (tests). Defaults to loadPolicy(repoRoot). */
  policy?: Policy;
  /** Preloaded repository content (tests) to avoid re-reading every file on startup. */
  repo?: RepoContent | null;
  /** Shared records for the startup load and every content sync (API host); absent = each load parses every file. */
  recordCache?: RecordCache;
  /** Skip startup importRepo when db is already pre-seeded with `repo` (tests). */
  skipStartupImport?: boolean;
  /** GitHub App issue filer for bug reports (broker path); absent -> manual-filing fallback. */
  issueFiler?: IssueFiler;
  /** Why issueFiler is absent: ISSUE_FILER=0 -> "disabled", no broker named -> "unconfigured" (the default). */
  issueFilerAbsence?: "disabled" | "unconfigured";
  /** Hard budget for the whole filing path in ms (tests); defaults to ISSUE_FILING_BUDGET_MS. */
  issueFilingBudgetMs?: number;
  /** Commit SHA of the boot content checkout, so startup import never settles a release older than an already-imported sync. */
  bootSha?: string | null;
  /** Automatic AI review (ADR 0035); absent = off (AUTO_REVIEW=0 or no AUTO_REVIEW_FUNCTION_NAME). */
  autoReview?: AutoReviewRuntime;
  /**
   * The review gate of ADR 0035 applies although this process has no auto-review runtime: the operator CLI on a host
   * whose API runs automatic review. Without it an operator's re-settle would decide findings on swarm reviews alone.
   */
  autoReviewGate?: boolean;
  /** Optional shutdown signal aborted when the server begins draining so pre-write I/O unwinds before DB close. */
  shutdownSignal?: AbortSignal;
  /** Content sync from main (ADR 0031), wired by server.ts on the API host; absent in tests and dev. */
  contentSync?: { trigger(sha?: string): { scheduled: true; sha: string | null } };
  /** SQL read layer for the snapshot and account routes (tests); defaults to sqliteReadLayer from sqlite-reads.ts. */
  sqliteReadLayer?: (db: Db) => Layer.Layer<SqlClient.SqlClient>;
  /** Read-only GitHub PR reader for reconciling and verifying orphan PRs during gate outages; absent in tests unless injected. */
  pullReader?: PullReader;
  /** Console for HTTP diagnostics (tests capture them); defaults to the Effect default, globalThis.console. */
  console?: Console.Console;
  /**
   * Build GET /api/v1/snapshot and run the corpus-based MCP tools in worker threads over read-only connections
   * (read-workers.ts). Needs a file-backed `db`. Absent = everything runs on the main thread.
   */
  readWorkers?: { spoolDir: string; url?: URL };
  /** Records each request's route pattern and time for the `api.load` line (api-load.ts); absent = not recorded. */
  load?: ApiLoad;
  /** Defer HttpRouter.toWebHandler() compilation until first HTTP request or ready() (tests). */
  lazyRouter?: boolean;
}

export interface Ctx extends Deps {
  policy: Policy;
  governance: GovernanceRoster;
  /** Last imported checkout of main (work packets embed subject files from it). */
  repo: RepoContent | null;
  /** Process/app startup instant from the injected clock, used for uptime reporting. */
  startedAt: Date;
  /** Read workers only: word index that answers `score()` for a whole corpus. */
  searchIndex?: SearchIndex;
  /** Read workers only: their connection cannot write, so the main thread records this person's throughput change. */
  deferThroughputAudit?: (person: number) => void;
  /** Runs a corpus-based MCP tool on a read worker; absent = on the calling thread. */
  toolWorker?: Pick<ReadWorker, "tool">;
  random: () => number;
  now(): Date;
}

export function makeCtx(deps: Deps): Ctx {
  const policy = deps.policy ?? loadPolicy(deps.repoRoot);
  const ctx: Ctx = {
    ...deps,
    policy,
    governance: loadGovernance(deps.repoRoot),
    repo: null,
    startedAt: deps.clock.now(),
    random: deps.random ?? Math.random,
    now: () => deps.clock.now(),
  };
  return ctx;
}

export function defaultConfig(over: Partial<ApiConfig> = {}): ApiConfig {
  return {
    siteOrigin: "https://shrincs.review",
    apiBase: "https://shrincs.review/api/v1",
    protocolVersion: "0.3.9",
    adminHttpControls: false,
    contentRepo: "shrincsnet/shrincs.review",
    exceptionTemplate: "eligibility-exception.yml",
    jobQuotaPerDay: 5, // 03 §2.3 B, Q-I4: 5 isolated-runner jobs per identity per UTC day (ADR 4005)
    maintainerFreshMinutes: 15,
    orchestratorRunMinutes: 60,
    minisignPubkey: null,
    minisignKeys: [],
    ...over,
  };
}
