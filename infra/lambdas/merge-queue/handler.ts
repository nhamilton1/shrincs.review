// merge-queue (01 REQ-751, REQ-752, REQ-753, REQ-755; 03 §2.3 D step 6, §3.2; T-31; ADR 5034).
// Reserved concurrency 1. Triggered by webhook-ingest (an event naming a PR; a passing gate names its PR in
// `external_id`, which a successful Actions suite can also look up) or by the 5-minute schedule (the backstop:
// one listing of every open PR, then per-PR checks for the PRs that listing does not rule out).
// Adds open PRs to GitHub's native merge queue when the required `shrincs-gate` check from
// `shrincs-review-bot` passed on the current head SHA and GitHub reports the PR
// mergeable. It never approves, merges directly, pushes or touches rulesets; the rulesets still decide what can
// merge. Idempotent: PRs already in the queue are skipped, and the enqueue is pinned to the head SHA that was
// checked (`expectedHeadOid`).
import { BudgetExhaustedError } from "../lib/github.ts";
import type { CheckRun, MergeQueueDeps, OpenPull, PullSummary, QueueGroup, QueueRemoval } from "./ports.ts";

// Matches merge_queue_schedule in infra/modules/github-app-broker/variables.tf (a test compares the two). It only
// paces the scan rotation: one turn per scheduled scan.
export const SCAN_INTERVAL_MS = 5 * 60_000;
// Port calls consider() makes for one PR: gate, queue history and the PR when it stops at an uncomputed
// `mergeable`; those three plus files and the enqueue when it goes all the way.
export const CALLS_TO_UNKNOWN = 3;
export const CALLS_TO_ENQUEUE = 5;
// Wait after a queue removal before the one retry (ADR 5034). Real time, independent of the scan schedule.
export const QUEUE_RETRY_COOLDOWN_MS = 15 * 60_000;
// Gate backstop (ADR 5034): hygiene posts the gate on a merge group once, when GitHub announces the group. If that
// one run is lost or late, the entry waits for the queue's check timeout with everything behind it. A scheduled
// scan asks again for the groups at the head that are older than the grace period and still have no gate run. Only
// the head can block merging, so only the head is looked at: asking for every group would add load to hygiene just
// when a rebuild has it busiest.
export const GATE_BACKSTOP_ENTRIES = 3;
export const GATE_BACKSTOP_GRACE_MS = 3 * 60_000;
// GitHub computes `mergeable` in the background after the first read (and again whenever the base moves). Wait
// once per run, then look a second time at the PRs that read as unknown.
export const MERGEABLE_WAIT_MS = 2_000;
// The gate's own tag for a PR head (hygiene posts `external_id: pr:<number>`).
const PR_GATE_ID = /^pr:([1-9]\d{0,9})$/;

/** Labels that hold a PR out of the queue even when the gate passed. */
export const HOLD_LABELS = new Set(["hygiene:lease-unverified", "hygiene:conflict", "hygiene:superseded", "kind:platform"]);

export type Skip =
  | "draft" | "base" | "held" | "gate-missing" | "gate-pending" | "gate-failed" | "queued" | "mergeable-unknown" | "not-mergeable"
  | "head-moved" | "platform" | "files-incomplete" | "closed" | "enqueue-unprocessable" | "queue-cooldown" | "queue-retry-limit"
  | "check-failed" | "check-pending" | "queue-failed-checks" | "queue-removed-manually";

export interface MergeQueueResult {
  enqueued: number[];
  skipped: Record<string, Skip>;
  calls: number;
  /** True when the run stopped at the per-run API or enqueue bound. */
  truncated: boolean;
  /** Set by main when the base branch does not exist yet; nothing was looked at (ADR 5062). */
  base_missing?: true;
  /** PRs whose merge group had no gate run and for which the scan asked hygiene again (ADR 5034 backstop). */
  gate_requested?: number[];
}

export interface MergeQueueEvent {
  kind?: string;
  repo?: string | null;
  pr?: { number?: number };
  review?: { pr: number };
  check?: { head_sha: string; pull_requests: number[]; conclusion?: string | null; app_slug?: string | null; external_id?: string | null };
  source?: string;
  time?: string;
}

type QueueCandidate = PullSummary & { requireGateTag?: true };

/** Platform PRs are merged by humans only (REQ-753); `baseline/**` is CODEOWNERS-gated but queued once approved (REQ-755). */
export function touchesPlatform(paths: string[], isPlatformPath: (p: string) => boolean): boolean {
  return paths.some((p) => isPlatformPath(p) && !p.startsWith("baseline/"));
}

/** Conclusions of a check run that mean the head commit failed it. Cancelled and skipped runs prove nothing either way. */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

/**
 * The newest run of every other check on the head commit that failed (ADR 5034). A PR whose own checks are red
 * would fail its merge group too, and take every entry queued behind it down with it.
 */
export function failedChecks(runs: CheckRun[], sha: string, gateCheckName: string, ignored: string[] = []): string[] {
  return otherChecks(runs, sha, gateCheckName, ignored).filter((r) => r.status === "completed" && FAILED_CONCLUSIONS.has(r.conclusion ?? "")).map((r) => r.name).sort();
}

/** The other checks on the head commit whose newest run has not finished. */
export function pendingChecks(runs: CheckRun[], sha: string, gateCheckName: string, ignored: string[] = []): string[] {
  return otherChecks(runs, sha, gateCheckName, ignored).filter((r) => r.status !== "completed").map((r) => r.name).sort();
}

// The newest run of each check on this head, per App and name, without the gate and the ignored names.
function otherChecks(runs: CheckRun[], sha: string, gateCheckName: string, ignored: string[]): CheckRun[] {
  const newest = new Map<string, CheckRun>();
  for (const r of runs) {
    if (r.head_sha !== sha || r.name === gateCheckName || ignored.includes(r.name)) continue;
    const key = `${r.app?.slug ?? ""}/${r.name}`;
    const seen = newest.get(key);
    if (!seen || r.id > seen.id) newest.set(key, r);
  }
  return [...newest.values()];
}

/**
 * The hold after removals from the queue since the gate passed (ADR 5034). A removal for failed checks, or by a
 * person, is not retried: the same head would fail or be removed again. Any other removal: wait after one, stop
 * after two. A new gate result (a new head, or a re-evaluation) starts the count again.
 */
export function removalHold(removed: QueueRemoval[], passedAt: number): "queue-failed-checks" | "queue-removed-manually" | "queue-retry-limit" | "queue-cooldown" | undefined {
  const removals = removed.map((r) => ({ at: Date.parse(r.at), reason: (r.reason ?? "").toLowerCase() })).filter((r) => r.at >= passedAt);
  if (removals.some((r) => r.reason === "failed_checks")) return "queue-failed-checks";
  if (removals.some((r) => r.reason === "manual")) return "queue-removed-manually";
  if (removals.length >= 2) return "queue-retry-limit";
  if (removals.length && Date.now() - removals[0]!.at < QUEUE_RETRY_COOLDOWN_MS) return "queue-cooldown";
  return undefined;
}

export class MergeQueue {
  private calls = 0;
  private attempts = 0;
  /** PRs whose mergeability GitHub had not computed on the first look. */
  private unknown: QueueCandidate[] = [];
  constructor(private readonly d: MergeQueueDeps) {}

  private async call<T>(f: () => Promise<T>): Promise<T> {
    if (this.calls >= this.d.config.maxApiCalls) throw new BudgetExhaustedError(this.d.config.maxApiCalls);
    this.calls++;
    return f();
  }

  /**
   * Why the listing alone rules a PR out, if it does. It may only leave out what consider() would skip too: every
   * rule here is one of consider()'s, read from older data, and a PR that passes is still decided by consider().
   */
  private screen(p: OpenPull): Skip | undefined {
    const c = this.d.config;
    if (p.draft) return "draft";
    if (p.base.ref !== c.baseRef) return "base";
    if (p.labels.some((l) => HOLD_LABELS.has(l.name))) return "held";
    if (p.gateRuns) {
      // The listing does not say which App posted a run or which is newest. No passing run from anyone: no gate.
      const green = p.gateRuns.filter((r) => r.status === "completed" && r.conclusion === "success");
      if (!green.length) return !p.gateRuns.length ? "gate-missing" : p.gateRuns.some((r) => r.status !== "completed") ? "gate-pending" : "gate-failed";
      if (p.queued) return "queued";
      // The real gate is one of the passing runs, so it passed no later than the latest of them.
      const hold = removalHold(p.removed, Math.max(...green.map((r) => Date.parse(r.completed_at ?? "") || 0)));
      if (hold) return hold;
    } else if (p.queued) return "queued";
    if (p.mergeable === false) return "not-mergeable";
    return undefined;
  }

  /**
   * The scan (scheduled, or an event that names nothing). One listing call per `pageSize` open PRs says which PRs
   * are worth the per-PR calls; PRs it rules out cost nothing more. The rest are walked in creation order. The
   * start moves by one PR per scan while they all fit the budget, so one PR that eats the budget cannot hide
   * the PRs after it. When they do not fit, it moves by as many PRs as the budget is sure to cover, so every
   * candidate is looked at within ceil(candidates / window) scans, however many PRs are open.
   */
  private async *scan(time: string | undefined, res: MergeQueueResult): AsyncGenerator<PullSummary> {
    const { config: c, github } = this.d;
    const open: OpenPull[] = [];
    for (let after: string | undefined; ; ) {
      const page = await this.call(() => github.listOpenPulls({ base: c.baseRef, gateCheckName: c.gateCheckName, first: c.pageSize, after }));
      open.push(...page.pulls);
      if (!(after = page.next)) break;
    }
    const candidates = open.filter((p) => {
      const why = this.screen(p);
      if (why) res.skipped[p.number] = why;
      return !why;
    });
    if (!candidates.length) return;
    const turn = time ? Math.floor(Date.parse(time) / SCAN_INTERVAL_MS) || 0 : 0;
    const window = Math.max(1, Math.floor((c.maxApiCalls - this.calls) / (CALLS_TO_UNKNOWN + CALLS_TO_ENQUEUE)));
    const start = (turn * (candidates.length > window ? window : 1)) % candidates.length;
    yield* candidates.slice(start);
    yield* candidates.slice(0, start);
  }

  // The required check, from the pinned App, on this exact head SHA; the newest run decides.
  private gateOf(runs: CheckRun[], sha: string): CheckRun | undefined {
    const c = this.d.config;
    return runs.filter((r) => r.name === c.gateCheckName && r.head_sha === sha && r.app?.slug === c.gateAppSlug)
      .sort((a, b) => b.id - a.id)[0];
  }

  private async latestGateRun(sha: string) {
    const { config: c, github } = this.d;
    return this.gateOf(await this.call(() => github.listCheckRunsForRef(sha, { check_name: c.gateCheckName })), sha);
  }

  // The gate webhook can arrive before GitHub accepts an enqueue. A later Actions suite has no
  // PR tag of its own, so read the live gate for a pointer and require that binding again in consider().
  private async *resolveActionsSuite(sha: string): AsyncGenerator<QueueCandidate> {
    const miss = (reason: string) => this.d.log("merge-queue.suite-discovery", { outcome: "miss", reason });
    if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return miss("invalid-sha");
    const gate = await this.latestGateRun(sha);
    if (!gate) return miss("gate-missing");
    if (gate.status !== "completed") return miss("gate-pending");
    if (gate.conclusion !== "success") return miss("gate-failed");
    if (!gate.external_id) {
      this.d.log("merge-queue.suite-discovery", { outcome: "legacy-commit-lookup" });
      const ids = await this.call(() => this.d.github.listOpenPullNumbers(sha));
      yield* this.lookupPulls(ids);
      return;
    }
    const tag = PR_GATE_ID.exec(gate.external_id);
    if (!tag) return miss("invalid-gate-tag");
    const pr = Number(tag[1]);
    this.d.log("merge-queue.suite-discovery", { outcome: "recovered", pr });
    const pull = await this.call(() => this.d.github.getPull(pr));
    yield { ...pull, requireGateTag: true };
  }

  private async *lookupPulls(ids: number[]): AsyncGenerator<PullSummary> {
    for (const n of new Set(ids)) {
      if (Number.isSafeInteger(n) && n > 0) yield await this.call(() => this.d.github.getPull(n));
    }
  }

  private async *candidates(ev: MergeQueueEvent, res: MergeQueueResult): AsyncGenerator<QueueCandidate> {
    const target = ev.pr?.number ?? ev.review?.pr;
    let ids = target !== undefined ? [target] : ev.check?.pull_requests;
    // Fork checks carry no PR numbers, and GitHub lists no PRs for a commit that only exists in a fork. The gate's
    // tag names the PR instead. It is only a pointer: consider() reads the gate, the head and the rest from GitHub.
    const sha = ev.check?.head_sha;
    if (!ids?.length && ev.check) {
      const tag = ev.check.external_id;
      const m = PR_GATE_ID.exec(tag ?? "");
      if (m) ids = [Number(m[1])];
      else if (tag) return; // a merge-group gate (`queue:`, `merge-group`, `revoked:`) names no PR to enqueue
      else if (ev.kind === "check_suite.completed" && ev.check.app_slug === "github-actions" && ev.check.conclusion === "success") {
        yield* this.resolveActionsSuite(ev.check.head_sha);
        return;
      }
      // Untagged checks (suites, older gates): resolve the commit rather than scanning all open PRs.
      else if (sha) ids = await this.call(() => this.d.github.listOpenPullNumbers(sha));
    }
    if (ids?.length) {
      yield* this.lookupPulls(ids);
    } else if (!ev.kind && !ev.check) {
      yield* this.scan(ev.source === "aws.events" ? ev.time : undefined, res);
    }
  }

  async run(ev: MergeQueueEvent = {}): Promise<MergeQueueResult> {
    this.calls = 0;
    this.attempts = 0;
    this.unknown = [];
    const res: MergeQueueResult = { enqueued: [], skipped: {}, calls: 0, truncated: false };
    let capped = false;
    try {
      // Recover missing head gates before admission can spend the scan's entire call budget.
      if (!ev.kind && !ev.check && !ev.pr && !ev.review) await this.gateBackstop(res);
      for await (const p of this.candidates(ev, res)) {
        // Keep what the second look needs for every PR waiting for it: a first pass that spends the whole budget
        // would leave them unknown again on the next scan, whenever the base moved in between.
        if (this.unknown.length && this.d.config.maxApiCalls - this.calls < CALLS_TO_ENQUEUE * (this.unknown.length + 1)) {
          res.truncated = true;
          break;
        }
        if ("state" in p && p.state !== "open") res.skipped[p.number] = "closed";
        else if (ev.check && p.head.sha !== ev.check.head_sha) res.skipped[p.number] = "head-moved";
        else await this.consider(p, res);
        if (this.attempts >= this.d.config.maxEnqueuePerRun) {
          res.truncated = capped = true;
          break;
        }
      }
      if (!capped) await this.secondLook(res);
    } catch (e) {
      if (!(e instanceof BudgetExhaustedError)) throw e;
      res.truncated = true;
    }
    res.calls = this.calls;
    return res;
  }

  private async gateBackstop(res: MergeQueueResult): Promise<void> {
    const { config: c, github } = this.d;
    const request = this.d.requestGroupGate;
    if (!request || !github.listQueueGroups) return;
    let groups: QueueGroup[];
    try {
      groups = await this.call(() => github.listQueueGroups!({ base: c.baseRef, first: GATE_BACKSTOP_ENTRIES, gateCheckName: c.gateCheckName, gateAppSlug: c.gateAppSlug }));
    } catch (e) {
      if (e instanceof BudgetExhaustedError) throw e;
      // The backstop must never fail the scan that feeds the queue.
      this.d.log("merge-queue.gate-backstop-unavailable", { error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      return;
    }
    const now = Date.now();
    for (const g of groups) {
      const age = now - Date.parse(g.created_at);
      // `gate === undefined`: the checks could not be read in full; asking again is not worth a wrong guess.
      if (g.gate !== false || !(age >= GATE_BACKSTOP_GRACE_MS)) continue;
      try {
        await request(g);
        (res.gate_requested ??= []).push(g.number);
        this.d.log("merge-queue.group-gate-requested", { pr: g.number, group_sha: g.head_sha, age_s: Math.round(age / 1000) });
      } catch (e) {
        this.d.log("merge-queue.group-gate-request-failed", { pr: g.number, group_sha: g.head_sha, error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      }
    }
  }

  /**
   * The first read of an uncomputed `mergeable` starts GitHub's computation. Without a second look the PR would
   * wait for the next scan, and again whenever the base moved in between. Same checks, same budget and cap.
   */
  private async secondLook(res: MergeQueueResult): Promise<void> {
    if (!this.unknown.length) return;
    await (this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(MERGEABLE_WAIT_MS);
    for (const p of this.unknown) {
      delete res.skipped[p.number];
      try {
        await this.consider(p, res, true);
      } catch (e) {
        res.skipped[p.number] = "mergeable-unknown";
        throw e;
      }
      if (this.attempts >= this.d.config.maxEnqueuePerRun) {
        res.truncated = true;
        break;
      }
    }
  }

  private async consider(p: QueueCandidate, res: MergeQueueResult, second = false): Promise<void> {
    const gh = this.d.github;
    const c = this.d.config;
    const skip = (why: Skip) => void (res.skipped[p.number] = why);
    if (p.draft) return skip("draft");
    if (p.base.ref !== c.baseRef) return skip("base");
    if (p.labels.some((l) => HOLD_LABELS.has(l.name))) return skip("held");
    const sha = p.head.sha;
    // One read of every check on the head: the gate, and whether any other check failed.
    const runs = await this.call(() => gh.listCheckRunsForRef(sha, {}));
    const gate = this.gateOf(runs, sha);
    // Older runs lack an external ID. Never let another PR's newer check clear a hold on a shared SHA.
    // A candidate discovered by its live tag must still have that binding when rechecked.
    if (!gate || ((p.requireGateTag || gate.external_id) && gate.external_id !== `pr:${p.number}`)) return skip("gate-missing");
    if (gate.status !== "completed") return skip("gate-pending");
    if (gate.conclusion !== "success") return skip("gate-failed");
    const failed = failedChecks(runs, sha, c.gateCheckName, c.ignoredChecks);
    if (failed.length) {
      this.d.log("merge-queue.check-failed", { pr: p.number, head_sha: sha, checks: failed.slice(0, 10) });
      return skip("check-failed");
    }
    // Opt-in: a check that is still running may yet fail. Its suite's completion event brings the PR back.
    if (c.waitForChecks && pendingChecks(runs, sha, c.gateCheckName, c.ignoredChecks).length) return skip("check-pending");
    const history = await this.call(() => gh.getQueueHistory(p.node_id));
    if (!history) return skip("closed");
    if (history.queued) return skip("queued");
    // A stale green gate must not keep re-enqueuing an ejected PR. Allow one delayed retry for transient CI,
    // none after a removal for failed checks or by a person.
    const hold = removalHold(history.removed, Date.parse(gate.completed_at ?? "") || 0);
    if (hold) return skip(hold);
    const detail = await this.call(() => gh.getPull(p.number));
    if (detail.state !== "open") return skip("closed");
    if (detail.head.sha !== sha) return skip("head-moved");
    if (detail.draft) return skip("draft");
    if (detail.base.ref !== c.baseRef) return skip("base");
    if (detail.labels.some((l) => HOLD_LABELS.has(l.name))) return skip("held");
    if (detail.mergeable === null) {
      if (!second) this.unknown.push(p);
      return skip("mergeable-unknown");
    }
    if (!detail.mergeable || detail.mergeable_state === "dirty") return skip("not-mergeable");
    const files = await this.call(() => gh.listPullFiles(p.number));
    // A partial listing (GitHub stops at 3000 files) could hide a platform path: leave the PR to a human.
    if (detail.changed_files === undefined || files.length < detail.changed_files) return skip("files-incomplete");
    // A rename's old path counts too: moving a file out of a platform path changes that path.
    const paths = files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
    if (touchesPlatform(paths, this.d.isPlatformPath)) return skip("platform");
    this.attempts++;
    const outcome = await this.call(() => gh.enqueuePullRequest({ pullRequestId: p.node_id, expectedHeadOid: sha }));
    if (outcome === "unprocessable") {
      this.d.log("merge-queue.enqueue-unprocessable", { pr: p.number, head_sha: sha });
      return skip("enqueue-unprocessable");
    }
    res.enqueued.push(p.number);
  }
}

export function makeHandler(deps: MergeQueueDeps) {
  return async (event: MergeQueueEvent) => {
    const r = await new MergeQueue(deps).run(event ?? {});
    deps.log("merge-queue: done", { enqueued: r.enqueued, skipped: r.skipped, calls: r.calls, truncated: r.truncated });
    return r;
  };
}
