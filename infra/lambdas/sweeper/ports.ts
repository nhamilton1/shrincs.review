// Ports for the sweeper. GitHub calls need a broker with pull_requests:write, issues:write, discussions:write and
// checks:read (no broker is assigned yet, ADR 5036). Method names follow REST, plus three GraphQL operations for
// Discussions (labels on Discussions exist only in GraphQL).
import type { Policy } from "../../../checker/src/policy.ts";
import type { FindingBundle, GovernanceRoster } from "../../../checker/src/model.ts";

export interface SweepPull {
  number: number;
  draft: boolean;
  head: { sha: string; ref: string };
  labels: { name: string }[];
}

export interface SweepCheckRun {
  id: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  started_at: string;
  app: { slug: string } | null;
  /** `shrincs-gate` sets `pr:<number>`: a head commit can belong to several PRs, each with its own verdict. */
  external_id?: string | null;
  /** `shrincs-gate` writes `reasons: <codes>` into its summary (REQ-577: structured fields only). */
  output?: { summary?: string | null } | null;
}

export interface SweepDiscussion {
  id: string; // GraphQL node ID
  number: number;
  title: string;
  labels: string[];
}

export interface SweeperGithubPort {
  /** GET /repos/{o}/{r}/pulls?state=open&sort=created&direction=asc&per_page=&page= */
  listPulls(q: { state: "open"; per_page: number; page: number }): Promise<SweepPull[]>;
  /** GET /repos/{o}/{r}/pulls/{n} (mergeability only). */
  getPull(n: number): Promise<{ mergeable: boolean | null; mergeable_state: string }>;
  /**
   * GET /repos/{o}/{r}/commits/{ref}/check-runs?check_name=&filter=all&per_page=&page= : every run of the check on
   * the commit, not only the latest (the gate posts a new run on each re-evaluation; staleness counts from the first).
   */
  listCheckRunsForRef(ref: string, q: { check_name: string; per_page: number; page: number }): Promise<SweepCheckRun[]>;
  /** POST /repos/{o}/{r}/issues/{n}/labels */
  addLabels(n: number, labels: string[]): Promise<void>;
  /** DELETE /repos/{o}/{r}/issues/{n}/labels/{name} */
  removeLabel(n: number, name: string): Promise<void>;
  /** PATCH /repos/{o}/{r}/pulls/{n} state=closed; the reason code goes into the structured check/API record. */
  closePull(n: number, reason: string): Promise<void>;
  /** GraphQL `repository.discussions(categoryId:, first:, after:)` for one category slug. */
  listDiscussions(q: { category: string; first: number; after?: string }): Promise<{ nodes: SweepDiscussion[]; endCursor?: string; hasNextPage: boolean }>;
  /** GraphQL `addLabelsToLabelable` (the adapter resolves names to label IDs). */
  addLabelsToLabelable(labelableId: string, labelNames: string[]): Promise<void>;
  /** GraphQL `removeLabelsFromLabelable`. */
  removeLabelsFromLabelable(labelableId: string, labelNames: string[]): Promise<void>;
}

export interface SweeperState {
  version: 1;
  /** UTC day of the current sweep. */
  day: string;
  phase: "discussions" | "prs" | "done";
  /** Discussions: GraphQL cursor; PRs: next page number as a string. */
  cursor?: string;
  /** PR number → ISO time the merge conflict was first seen (kept across days). */
  conflict_since: Record<string, string>;
  main_sha?: string;
  /** `loadMain` attempts today that have not loaded main yet (a Lambda OOM kill ends one without any handler). */
  load_main_attempts?: number;
  /** ISO timestamp when the latest PR pass completed (recorded when `resweepIntervalMinutes` is configured). */
  completed_at?: string;
}

export interface SweeperConfig {
  gateCheckName: string;
  gateAppSlug: string;
  findingsCategory: string;
  staleWarnDays: number;
  staleCloseDays: number;
  conflictCloseDays: number;
  pageSize: number;
  /** GitHub calls per invocation (REQ-732 "sized to finish well inside the time limit"). */
  maxApiCalls: number;
  /** Optional cooldown in minutes after which a completed day's sweep starts another open-PR pass. */
  resweepIntervalMinutes?: number;
}

export interface SweeperDeps {
  config: SweeperConfig;
  github: SweeperGithubPort;
  /** Findings, governance roster and policy at `main` (tarball via contents API, unpacked to /tmp by the adapter). */
  loadMain(): Promise<{ sha: string; findings: FindingBundle[]; governance: GovernanceRoster; policy: Policy }>;
  /** S3 GetObject/PutObject of the JSON state (undefined when absent). */
  state: { getObject(): Promise<string | undefined>; putObject(body: string): Promise<void> };
  /** POST /internal/events (HMAC); best effort. */
  postEvent(ev: Record<string, unknown>): Promise<void>;
  /** Milliseconds left before the Lambda deadline (context.getRemainingTimeInMillis). */
  timeLeftMs(): number;
  now(): Date;
  log(msg: string, data?: Record<string, unknown>): void;
}
