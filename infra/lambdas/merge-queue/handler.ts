// merge-queue (01 REQ-751, REQ-752, REQ-753, REQ-755; 03 §2.3 D step 6, §3.2; T-31; ADR 5034).
// Reserved concurrency 1. Triggered by webhook-ingest (an event naming a PR) or by the 15-minute schedule (full,
// bounded scan). Adds open PRs to GitHub's native merge queue when the required `shrincs-gate` check from
// `shrincs-review-bot` passed on the current head SHA and GitHub reports the PR mergeable. It never approves,
// merges directly, pushes or touches rulesets; the rulesets still decide what can merge. Idempotent: PRs already
// in the queue are skipped, and the enqueue is pinned to the head SHA that was checked (`expectedHeadOid`).
import { BudgetExhaustedError } from "../lib/github.ts";
import type { MergeQueueDeps, PullSummary } from "./ports.ts";

// Matches merge_queue_schedule in infra/modules/github-app-broker/variables.tf.
const SCAN_INTERVAL_MS = 15 * 60_000;

/** Labels that hold a PR out of the queue even when the gate passed. */
export const HOLD_LABELS = new Set(["hygiene:lease-unverified", "hygiene:conflict", "hygiene:superseded", "kind:platform"]);

export type Skip =
  | "draft" | "base" | "held" | "gate-missing" | "gate-pending" | "gate-failed" | "queued" | "mergeable-unknown" | "not-mergeable"
  | "head-moved" | "platform" | "files-incomplete" | "closed" | "enqueue-unprocessable" | "queue-cooldown" | "queue-retry-limit";

export interface MergeQueueResult {
  enqueued: number[];
  skipped: Record<string, Skip>;
  calls: number;
  /** True when the run stopped at the per-run API or enqueue bound. */
  truncated: boolean;
  /** Set by main when the base branch does not exist yet; nothing was looked at (ADR 5062). */
  base_missing?: true;
}

export interface MergeQueueEvent {
  kind?: string;
  repo?: string | null;
  pr?: { number?: number };
  review?: { pr: number };
  check?: { head_sha: string; pull_requests: number[]; conclusion?: string | null; app_slug?: string | null };
  source?: string;
  time?: string;
}

/** Platform PRs are merged by humans only (REQ-753); `baseline/**` is CODEOWNERS-gated but queued once approved (REQ-755). */
export function touchesPlatform(paths: string[], isPlatformPath: (p: string) => boolean): boolean {
  return paths.some((p) => isPlatformPath(p) && !p.startsWith("baseline/"));
}

export class MergeQueue {
  private calls = 0;
  private attempts = 0;
  constructor(private readonly d: MergeQueueDeps) {}

  private async call<T>(f: () => Promise<T>): Promise<T> {
    if (this.calls >= this.d.config.maxApiCalls) throw new BudgetExhaustedError(this.d.config.maxApiCalls);
    this.calls++;
    return f();
  }

  /** Scheduled scans rotate the first page so a permanently busy prefix cannot consume every run. */
  private async *scan(time?: string): AsyncGenerator<PullSummary> {
    const { config: c, github } = this.d;
    const turn = time ? Math.floor(Date.parse(time) / SCAN_INTERVAL_MS) || 0 : 0;
    // Reserve two list calls (page 1 for Link, then the starting page) and five port calls per candidate.
    const pageSize = time ? Math.min(c.pageSize, c.maxEnqueuePerRun, Math.max(1, Math.floor((c.maxApiCalls - 2) / 5))) : c.pageSize;
    const load = (page: number) => this.call(() => github.listPulls({ state: "open", base: c.baseRef, per_page: pageSize, page }));
    const first = await load(1);
    const last = first.lastPage;
    const start = last ? turn % last : 0;
    for (let i = 0; !last || i < last; i++) {
      const page = 1 + (last ? (start + i) % last : i);
      const { pulls } = page === 1 ? first : await load(page);
      // File pagination and retries also consume the HTTP budget. Rotate within the starting page each cycle.
      if (i === 0 && pulls.length) {
        const offset = Math.floor(turn / (last ?? 1)) % pulls.length;
        yield* pulls.slice(offset);
        yield* pulls.slice(0, offset);
      } else yield* pulls;
      if (!last && pulls.length < pageSize) break;
    }
  }

  private async *candidates(ev: MergeQueueEvent): AsyncGenerator<PullSummary> {
    const target = ev.pr?.number ?? ev.review?.pr;
    let ids = target !== undefined ? [target] : ev.check?.pull_requests;
    // Fork checks often omit PR numbers. Resolve the commit rather than scanning all open PRs on every suite.
    const sha = ev.check?.head_sha;
    if (!ids?.length && sha) ids = await this.call(() => this.d.github.listOpenPullNumbers(sha));
    if (ids?.length) {
      for (const n of new Set(ids)) {
        if (Number.isSafeInteger(n) && n > 0) yield await this.call(() => this.d.github.getPull(n));
      }
    } else if (!ev.kind && !ev.check) {
      yield* this.scan(ev.source === "aws.events" ? ev.time : undefined);
    }
  }

  async run(ev: MergeQueueEvent = {}): Promise<MergeQueueResult> {
    this.calls = 0;
    this.attempts = 0;
    const res: MergeQueueResult = { enqueued: [], skipped: {}, calls: 0, truncated: false };
    try {
      for await (const p of this.candidates(ev)) {
        if ("state" in p && p.state !== "open") res.skipped[p.number] = "closed";
        else if (ev.check && p.head.sha !== ev.check.head_sha) res.skipped[p.number] = "head-moved";
        else await this.consider(p, res);
        if (this.attempts >= this.d.config.maxEnqueuePerRun) {
          res.truncated = true;
          break;
        }
      }
    } catch (e) {
      if (!(e instanceof BudgetExhaustedError)) throw e;
      res.truncated = true;
    }
    res.calls = this.calls;
    return res;
  }

  private async consider(p: PullSummary, res: MergeQueueResult): Promise<void> {
    const gh = this.d.github;
    const c = this.d.config;
    const skip = (why: Skip) => void (res.skipped[p.number] = why);
    if (p.draft) return skip("draft");
    if (p.base.ref !== c.baseRef) return skip("base");
    if (p.labels.some((l) => HOLD_LABELS.has(l.name))) return skip("held");
    const sha = p.head.sha;
    // The required check, from the pinned App, on this exact head SHA; the newest run decides.
    const runs = (await this.call(() => gh.listCheckRunsForRef(sha, { check_name: c.gateCheckName })))
      .filter((r) => r.name === c.gateCheckName && r.head_sha === sha && r.app?.slug === c.gateAppSlug)
      .sort((a, b) => b.id - a.id);
    const gate = runs[0];
    // Older runs lack an external ID. Never let another PR's newer check clear a hold on a shared SHA.
    if (!gate || (gate.external_id && gate.external_id !== `pr:${p.number}`)) return skip("gate-missing");
    if (gate.status !== "completed") return skip("gate-pending");
    if (gate.conclusion !== "success") return skip("gate-failed");
    const history = await this.call(() => gh.getQueueHistory(p.node_id));
    if (!history) return skip("closed");
    if (history.queued) return skip("queued");
    // A stale green gate must not keep re-enqueuing an ejected PR. Allow one delayed retry for transient CI.
    const passedAt = Date.parse(gate.completed_at ?? "") || 0;
    const removals = history.removed.map(Date.parse).filter((t) => t >= passedAt);
    if (removals.length >= 2) return skip("queue-retry-limit");
    if (removals.length && Date.now() - removals[0]! < SCAN_INTERVAL_MS) return skip("queue-cooldown");
    const detail = await this.call(() => gh.getPull(p.number));
    if (detail.state !== "open") return skip("closed");
    if (detail.head.sha !== sha) return skip("head-moved");
    if (detail.draft) return skip("draft");
    if (detail.base.ref !== c.baseRef) return skip("base");
    if (detail.labels.some((l) => HOLD_LABELS.has(l.name))) return skip("held");
    if (detail.mergeable === null) return skip("mergeable-unknown");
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
