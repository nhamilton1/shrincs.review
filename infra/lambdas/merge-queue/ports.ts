// Ports for merge-queue. All GitHub calls use a `broker-merge` installation token (contents:write,
// pull_requests:write; 03 §2.3 D item 3). Method names follow the REST operations; the merge-queue calls are
// GraphQL (`enqueuePullRequest`, `PullRequest.mergeQueueEntry`) because REST has no merge-queue endpoint, and so is
// the scan's listing of open PRs, because one query returns what REST needs three calls per PR for.
// There is deliberately no method to approve, merge, push, or touch rulesets (REQ-751, T-31).

export interface PullSummary {
  number: number;
  node_id: string;
  draft: boolean;
  head: { sha: string; ref: string };
  base: { ref: string };
  labels: { name: string }[];
}

export interface PullDetail extends PullSummary {
  state: string;
  /** null while GitHub is still computing mergeability. */
  mergeable: boolean | null;
  mergeable_state: string;
  /** GitHub's count of changed files; the files listing stops at 3000. */
  changed_files?: number;
}

/** One open PR as the scan's listing sees it. Only used to leave PRs out; consider() decides (ADR 5034). */
export interface OpenPull extends PullSummary {
  /** null while GitHub is still computing mergeability. */
  mergeable: boolean | null;
  queued: boolean;
  /** Recent removals from the merge queue (bounded window from the listing query), oldest first. */
  removed: QueueRemoval[];
  /** Last update timestamp (ISO 8601), used to avoid racing newly opened PR webhooks in the missing-gate backstop. */
  updated_at?: string;
  /**
   * Every check run named `gateCheckName` on the head commit, from any App. Undefined when the listing could not
   * read all of them (more than it pages, or the token may not read checks through GraphQL).
   */
  gateRuns?: { status: string; conclusion: string | null; completed_at?: string | null }[];
  /** With `recordFiles` in the listing query: the PR's files when the listing holds all of them (at most 5), else undefined. */
  files?: { filename: string; status: string }[];
  /**
   * Check runs named `ciMergeGroupCheck` on the head commit when `requireCiMergeGroup` is enabled. Undefined when the
   * listing did not request or could not read them in full.
   */
  ciMergeGroupRuns?: { status: string; conclusion: string | null }[];
}

/** One removal from the merge queue: when, and GitHub's reason (`failed_checks`, `manual`, ...) when it gives one. */
export interface QueueRemoval {
  at: string;
  reason?: string | null;
}

export interface CheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  completed_at?: string | null;
  external_id?: string | null;
  app: { slug: string } | null;
}

/** One entry of the merge queue and its merge group, as the gate backstop sees it (ADR 5034). */
export interface QueueGroup {
  number: number;
  /** The merge group commit GitHub tests for this entry, and the commit it was built on (the entry before it, or the base branch). */
  head_sha: string;
  base_sha: string;
  /** When GitHub first asked for checks on the group commit (its earliest check suite). */
  created_at: string;
  /** Whether the gate App has posted a `gateCheckName` run on the group commit, finished or not. Undefined: unreadable. */
  gate?: boolean;
}

export interface MergeQueueGithubPort {
  /** GraphQL `repository.pullRequests(states: OPEN, baseRefName:, orderBy: CREATED_AT ASC)`, one page per call. */
  listOpenPulls(q: { base: string; gateCheckName: string; ciMergeGroupCheck?: string; first: number; after?: string; recordFiles?: boolean }): Promise<{ pulls: OpenPull[]; next?: string }>;
  /** GET /repos/{owner}/{repo}/commits/{sha}/pulls; candidates only, not proof of the current head. */
  listOpenPullNumbers(sha: string): Promise<number[]>;
  /** GET /repos/{owner}/{repo}/pulls/{pull_number} */
  getPull(number: number): Promise<PullDetail>;
  /** GET /repos/{owner}/{repo}/pulls/{pull_number}/files (adapter pages up to GitHub's 3000-file limit). */
  listPullFiles(number: number): Promise<{ filename: string; previous_filename?: string; status?: string }[]>;
  /** GET /repos/{owner}/{repo}/commits/{ref}/check-runs, every check on the commit, or only `check_name` when given. */
  listCheckRunsForRef(ref: string, q: { check_name?: string }): Promise<CheckRun[]>;
  /** Current queue membership and recent removals (at least maxQueueRemovals * 3, capped at 100) for this PR, in one GraphQL read. */
  getQueueHistory(pullRequestId: string): Promise<{ queued: boolean; removed: QueueRemoval[] } | null>;
  /** GraphQL `repository.mergeQueue(branch:).entries(first:)`, in queue order. Optional: without it there is no gate backstop. */
  listQueueGroups?(q: { base: string; first: number; gateCheckName: string; gateAppSlug: string }): Promise<QueueGroup[] & { totalCount?: number }>;
  /** GraphQL `enqueuePullRequest(input: {pullRequestId, expectedHeadOid})`. The repo's queue is squash-only. */
  enqueuePullRequest(input: { pullRequestId: string; expectedHeadOid: string }): Promise<"enqueued" | "unprocessable">;
  /** PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge (squash) for AWS-managed direct record-PR merging. */
  mergePullRequest?(input: { pullNumber: number; expectedHeadOid: string }): Promise<"merged" | "conflict" | "unprocessable">;
}

export interface MergeQueueConfig {
  baseRef: string;
  gateCheckName: string; // shrincs-gate
  gateAppSlug: string; // shrincs-review-bot
  /** At most this many PRs are enqueued per run (REQ-751 batch size). */
  maxEnqueuePerRun: number;
  /** GitHub calls per run (merge/sweep share of the REST budget, REQ-762). */
  maxApiCalls: number;
  /** Open PRs per listing call of a scan (GraphQL allows 100 at most). */
  pageSize: number;
  /** Check names whose failure does not keep a PR out of the queue (ADR 5034). Empty by default. */
  ignoredChecks?: string[];
  /** Also keep a PR out while another check on its head is still running (ADR 5034). Off by default. */
  waitForChecks?: boolean;
  /** Require a completed `ciMergeGroupCheck` check run (e.g. skipped `ci-merge-group`) on the PR head before enqueueing. Off by default. */
  requireCiMergeGroup?: boolean;
  /** Name of the merge-group CI check run required on `main` (default `ci-merge-group`). */
  ciMergeGroupCheck?: string;
  /** Removals since the latest green check at or above which re-enqueue stops (`queue-failed-checks` / `queue-retry-limit`). Default 2. */
  maxQueueRemovals?: number;
  /** Maximum GraphQL open-PR pages walked per scheduled scan. Default `MAX_SCAN_PAGES` (20). */
  maxScanPages?: number;
  /** Squash-merge eligible record-only PRs directly from AWS instead of routing them through GitHub's Merge Queue. */
  directMergeRecords?: boolean;
  /**
   * Leave record-only PRs to the merge train (ADR 5098): neither enqueue nor merge them. Exclusive with
   * `directMergeRecords` (two writers moving main for the same PRs); configFromEnv refuses both.
   */
  handOffRecordsToTrain?: boolean;
  /** Milliseconds to pause between direct merges during scheduled scans to stay under GitHub secondary mutation limits. */
  directMergePaceMs?: number;
}

export interface ScanCursorState {
  cursor?: string;
  cycle: number;
}

/** One missing-gate request history for a PR head, keyed `${pr}:${head_sha}` in the backoff map (epoch ms). */
export interface PrGateBackoffEntry {
  /** When the scan first asked hygiene for this PR head. */
  first: number;
  /** When the scan last asked hygiene for this PR head. */
  last: number;
  /** How many times the scan has asked hygiene for this PR head. */
  count: number;
}

export type PrGateBackoffState = Record<string, PrGateBackoffEntry>;

export interface MergeQueueDeps {
  config: MergeQueueConfig;
  github: MergeQueueGithubPort;
  /** Platform path test (policy/paths.yaml `platform`), e.g. checker `isPlatformPath`. */
  isPlatformPath(path: string): boolean;
  log(msg: string, data?: Record<string, unknown>): void;
  /** Wait before the second look at PRs whose mergeability was still unknown. Defaults to a real timer. */
  sleep?(ms: number): Promise<void>;
  /**
   * Ask `hygiene` to evaluate a merge group again and post its gate (ADR 5034 backstop). Absent: no backstop.
   * It must not throw for a group that is gone; hygiene decides from GitHub.
   */
  requestGroupGate?(group: QueueGroup): Promise<void>;
  /** Ask `hygiene` to evaluate an open PR whose initial gate run is missing. */
  requestPrGate?(pr: OpenPull): Promise<void>;
  /** Warm-worker and optionally S3-persisted pagination cursor so bounded scheduled scans walk all open PRs across runs. */
  scanCursor?: {
    get(): string | undefined;
    set(cursor: string | undefined): void;
    cycle?: number;
    load?(): Promise<ScanCursorState | undefined>;
    save?(state: ScanCursorState): Promise<void>;
  };
  /**
   * Persisted history of the scan's missing-gate requests per PR head, so a head that hygiene cannot finish is not
   * asked again every scan. Absent, unreadable or corrupt: an empty map, which only means more requests.
   */
  prGateBackoff?: {
    load(): Promise<PrGateBackoffState | undefined>;
    save(state: PrGateBackoffState): Promise<void>;
  };
  /** Optional hook invoked when `runEffect` catches a `RateLimitedError` so callers can arm core deferral windows. */
  onRateLimited?(error: { waitMs: number; exhaustedResource?: string }): void;
}

/** Raised when a commit has more check runs than MAX_CHECK_RUN_PAGES can fetch, so its checks cannot be verified. */
export class CheckRunsTruncatedError extends Error {
  readonly _tag = "MergeQueue.CheckRunsTruncatedError";
  constructor(readonly fetched: number, readonly total: number) {
    super(`merge-queue: check-runs truncated (${fetched}/${total})`);
    this.name = "CheckRunsTruncatedError";
  }
}
