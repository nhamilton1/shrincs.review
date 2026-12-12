// Ports for merge-queue. All GitHub calls use a `broker-merge` installation token (contents:write,
// pull_requests:write; 03 §2.3 D item 3). Method names follow the REST operations; the two merge-queue calls are
// GraphQL (`enqueuePullRequest`, `PullRequest.mergeQueueEntry`) because REST has no merge-queue endpoint.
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

export interface MergeQueueGithubPort {
  /** GET /repos/{owner}/{repo}/pulls?state=open&base=&sort=created&direction=asc&per_page=&page= */
  listPulls(q: { state: "open"; base: string; per_page: number; page: number }): Promise<{ pulls: PullSummary[]; lastPage?: number }>;
  /** GET /repos/{owner}/{repo}/commits/{sha}/pulls; candidates only, not proof of the current head. */
  listOpenPullNumbers(sha: string): Promise<number[]>;
  /** GET /repos/{owner}/{repo}/pulls/{pull_number} */
  getPull(number: number): Promise<PullDetail>;
  /** GET /repos/{owner}/{repo}/pulls/{pull_number}/files (adapter pages up to GitHub's 3000-file limit). */
  listPullFiles(number: number): Promise<{ filename: string; previous_filename?: string }[]>;
  /** GET /repos/{owner}/{repo}/commits/{ref}/check-runs?check_name= */
  listCheckRunsForRef(ref: string, q: { check_name: string }): Promise<CheckRun[]>;
  /** Current queue membership and the last two removal timestamps for this PR, in one GraphQL read. */
  getQueueHistory(pullRequestId: string): Promise<{ queued: boolean; removed: string[] } | null>;
  /** GraphQL `enqueuePullRequest(input: {pullRequestId, expectedHeadOid})`. The repo's queue is squash-only. */
  enqueuePullRequest(input: { pullRequestId: string; expectedHeadOid: string }): Promise<"enqueued" | "unprocessable">;
}

export interface MergeQueueConfig {
  baseRef: string;
  gateCheckName: string; // shrincs-gate
  gateAppSlug: string; // shrincs-review-bot
  /** At most this many PRs are enqueued per run (REQ-751 batch size). */
  maxEnqueuePerRun: number;
  /** GitHub calls per run (merge/sweep share of the REST budget, REQ-762). */
  maxApiCalls: number;
  pageSize: number;
}

export interface MergeQueueDeps {
  config: MergeQueueConfig;
  github: MergeQueueGithubPort;
  /** Platform path test (policy/paths.yaml `platform`), e.g. checker `isPlatformPath`. */
  isPlatformPath(path: string): boolean;
  log(msg: string, data?: Record<string, unknown>): void;
}
