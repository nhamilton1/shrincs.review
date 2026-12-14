// Real TaskApiPort / GithubPort for the orchestrator, built on the shared lib clients (infra/lambdas/lib).
// User-written text read here (PR titles/bodies, graph node summaries) is wrapped in a REQ-572 envelope at once and
// only ever reaches the reader step (REQ-578).
import * as Effect from "effect/Effect";
import { envelope } from "../../../checker/src/envelope.ts";
import { parseFrontMatter } from "../../../checker/src/frontmatter.ts";
import { parseBranch } from "../../../checker/src/pr.ts";
import type { GhPull, GitHubClient } from "../lib/github.ts";
import type { FetchLike } from "../lib/ports.ts";
import type { TaskApiClient } from "../lib/task-api.ts";
import type { PrExec } from "./executor.ts";
import { isFindingId, isLeaseId, isNodeId, isNonNegInt, isPosInt, isTaskId } from "./ids.ts";
import type { GithubPort, RunReport, TaskApiPort } from "./handler.ts";
import type { GraphNodeInput, IntakeItem, OrchestratorPrStats, QueueStats, ReassignableLease, TaskStat } from "./types.ts";

/** Pause scopes that stop the orchestrator (ADR 5041). */
export const PAUSE_SCOPES = new Set(["global", "orchestrator", "kind:orchestrator"]);
const REVIEW_KINDS = new Set(["finding-review", "object-review", "statement-check"]);
const MAX_GRAPH_NODES = 30;

export interface TaskApiAdapterOptions {
  api: TaskApiClient;
  github: () => GitHubClient;
  base: string;
  fetch: FetchLike;
  timeoutMs?: number;
}

/**
 * Task API port. Reads use the public snapshot routes and the HMAC-signed grace-lease route; the one mutation
 * (reassign) uses the per-run orchestrator credential from POST /internal/orchestrator/credential (01 §6.1).
 */
export class TaskApiAdapter implements TaskApiPort {
  private credential: { runId: string; token: string } | undefined;
  // Shared while pending: the pass reads intake and queue stats concurrently, and both need the same PR listing.
  private intakePending: Promise<IntakeItem[]> | undefined;
  constructor(private readonly o: TaskApiAdapterOptions) {}

  async orchestratorPaused(): Promise<boolean> {
    const s = await this.o.api.publicGet<{ pauses?: { scope?: string }[] }>("/api/v1/status");
    return (s.pauses ?? []).some((p) => typeof p.scope === "string" && PAUSE_SCOPES.has(p.scope));
  }

  /** GET /internal/leases/reassignable (ADR 5014): expired/released slots not yet returned to the queue. */
  async reassignableLeases(): Promise<ReassignableLease[]> {
    return (await this.o.api.allReassignableLeases({ maxPages: 2 }))
      .filter((l) => (l.state === "expired" || l.state === "released") && !l.reassigned && isLeaseId(l.id) && isTaskId(l.task) && isNonNegInt(l.slot))
      .map((l) => ({ id: l.id, task: l.task, slot: l.slot, state: l.state, reassigned: l.reassigned, release_reason: l.release_reason }));
  }

  /** New findings: open PRs labelled `state:intake` on `t/…/FND-…` branches. Title and body are enveloped. */
  intake(): Promise<IntakeItem[]> {
    // A failed listing is not kept: the next call lists again.
    return this.intakePending ??= this.listIntake().catch((e: unknown) => {
      this.intakePending = undefined;
      throw e;
    });
  }

  private async listIntake(): Promise<IntakeItem[]> {
    const pulls = await this.o.github().paginate<GhPull>(`/repos/${this.o.github().repo}/pulls`, { state: "open", sort: "created", direction: "desc" }, undefined, 2);
    const out: IntakeItem[] = [];
    for (const p of pulls) {
      const labels = (p.labels ?? []).map((l) => l.name);
      const b = parseBranch(p.head.ref);
      if (!labels.includes("state:intake") || b?.kind !== "finding" || !isFindingId(b.finding) || !isPosInt(p.number)) continue;
      out.push({ object_id: b.finding, kind: "finding", target: { type: "pr", number: p.number }, labels, text: envelope(`${p.title}\n${p.body ?? ""}`, b.finding, isPosInt(p.user?.id) ? p.user.id : null) });
    }
    return out;
  }

  async taskStats(): Promise<TaskStat[]> {
    const r = await this.o.api.publicGet<{ tasks: { id: string; kind: string; priority: number; slots: number; active: number; fulfilled: number }[] }>("/api/v1/tasks");
    // Release counts per reason are not exposed by the API yet: `releases` stays empty (task refiner idles).
    return r.tasks.filter((t) => isTaskId(t.id)).map((t) => ({ task: t.id, kind: t.kind, priority: Number(t.priority) || 0, open_slots: Math.max(0, t.slots - t.active - t.fulfilled), releases: {} }));
  }

  /** Public GET /api/v1/queue: open review slots per kind give the review backlog. */
  async queueStats(): Promise<QueueStats> {
    const q = await this.o.api.publicGet<{ kinds?: { kind: string; open_slots: number }[] }>("/api/v1/queue");
    const backlog = (q.kinds ?? []).filter((k) => REVIEW_KINDS.has(k.kind)).reduce((a, k) => a + Math.max(0, Number(k.open_slots) || 0), 0);
    const intake = await this.intake();
    return { review_backlog: backlog, oldest_review_age_hours: 0, intake_last_24h: intake.length, open_findings: intake.length };
  }

  async reassign(lease: string, reason: string, idempotencyKey: string, runId: string): Promise<void> {
    if (!/^LSE-\d+$/.test(lease)) throw new Error("reassign: bad lease id");
    if (this.credential?.runId !== runId) this.credential = { runId, token: (await this.o.api.orchestratorCredential(runId)).access_token };
    const res = await this.o.fetch(`${this.o.base.replace(/\/+$/, "")}/api/v1/admin/leases/${lease}/reassign`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.credential.token}`, "content-type": "application/json", "idempotency-key": idempotencyKey, accept: "application/json", "user-agent": "shrincs-review-orchestrator" },
      body: JSON.stringify({ reason }),
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 8000),
    });
    if (!res.ok) throw new Error(`reassign ${lease}: HTTP ${res.status}`);
  }

  async publishRunReport(report: RunReport): Promise<void> {
    await this.o.api.postEvent({ type: "orchestrator.run", run: report }, `orchestrator-run-${report.id}`);
  }
}

export interface GithubAdapterOptions {
  github: () => GitHubClient;
  defaultBranch?: string;
  /** Commit identity of the orchestrator App bot (UNVERIFIED: the real `<id>+<slug>[bot]` noreply address). */
  committer?: { name: string; email: string };
  model: string;
}

// The client owns retry policy. Keep each dispatch lazy and preserve its rejection at the Promise port.
function githubCall<A>(dispatch: () => Promise<A>) {
  return Effect.tryPromise({ try: dispatch, catch: (cause) => cause });
}

function graphNode(file: { name: string; path: string }, text: string | undefined): GraphNodeInput | undefined {
  if (text === undefined) return;
  let data: Record<string, unknown>;
  try {
    data = parseFrontMatter(text, file.path).data;
  } catch {
    return;
  }
  // The ID must be exactly the file stem and a well-formed concept ID; anything else is dropped (REQ-578).
  const id = data.id;
  if (id !== file.name.replace(/\.md$/, "") || !isNodeId(id, "concept")) return;
  const summary = typeof data.summary === "string" ? data.summary : "";
  const authors = Array.isArray(data.authors) && isPosInt(data.authors[0]) ? data.authors[0] : null;
  const links = Array.isArray(data.links) ? data.links.length : 0;
  return { object_id: id, inbound_links: 0, outbound_links: links, text: envelope(summary, id, authors) };
}

export class GithubAdapter implements GithubPort {
  private readonly branch: string;
  constructor(private readonly o: GithubAdapterOptions) {
    this.branch = o.defaultBranch ?? "main";
  }
  private get gh(): GitHubClient {
    return this.o.github();
  }
  private repoPath(rest: string): string {
    return `/repos/${this.gh.repo}${rest}`;
  }

  async orchestratorPrStats(windowDays: number): Promise<OrchestratorPrStats> {
    const repoLower = this.gh.repo.toLowerCase();
    const isOrch = (p: GhPull) =>
      p.head.ref.startsWith("orchestrator/") &&
      p.head.repo?.full_name?.toLowerCase() === repoLower &&
      p.user?.login === "shrincs-review-orchestrator[bot]";
    const open = (await this.gh.paginate<GhPull>(this.repoPath("/pulls"), { state: "open" }, undefined, 3)).filter(isOrch).length;
    const since = Date.now() - windowDays * 86_400_000;
    const closed = (await this.gh.paginate<GhPull & { closed_at?: string | null; merged_at?: string | null }>(this.repoPath("/pulls"), { state: "closed", sort: "updated", direction: "desc" }, undefined, 3))
      .filter((p) => isOrch(p) && p.closed_at && Date.parse(p.closed_at) >= since);
    // REQ-816: bait/moot closures are excluded; any other unmerged close counts as rejected.
    const excluded = (p: GhPull) => (p.labels ?? []).some((l) => /moot|bait/.test(l.name));
    const decided = closed.filter((p) => !excluded(p));
    const approved = decided.filter((p) => p.merged_at).length;
    return { open, approved, rejected_as_malfunction: decided.length - approved };
  }

  async areas(): Promise<string[]> {
    return (await this.gh.listDir(this.branch, "graph/spec"))
      .map((e) => /^SPC-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/.exec(e.name)?.[1])
      .filter((s): s is string => !!s);
  }

  /** Concept nodes (up to 30 per pass, to bound GitHub calls). The summary text is enveloped. */
  graphNodes(): Promise<GraphNodeInput[]> {
    return Effect.runPromise(Effect.gen({ self: this }, function* () {
      const entries = yield* githubCall(() => this.gh.listDir(this.branch, "graph/concepts"));
      const files = entries.filter((e) => /^CON-[a-z0-9-]+\.md$/.test(e.name)).slice(0, MAX_GRAPH_NODES);
      const nodes = yield* Effect.forEach(files, (file) =>
        Effect.map(githubCall(() => this.gh.getFileContent(this.branch, file.path)), (text) => graphNode(file, text)),
        { concurrency: 1 });
      return nodes.filter((node) => node !== undefined);
    }));
  }

  async setLabel(target: { type: "issue" | "pr" | "discussion"; number: number }, op: "add" | "remove", label: string): Promise<void> {
    if (target.type === "discussion") throw new Error("discussion labels are not wired yet");
    if (op === "add") await this.gh.addLabels(target.number, [label]);
    else await this.gh.removeLabel(target.number, label);
  }

  /** One commit on a new `orchestrator/**` branch (tree → commit → ref), then the PR. */
  openPr(pr: PrExec): Promise<number> {
    return Effect.runPromise(Effect.gen({ self: this }, function* () {
      if (!pr.branch.startsWith("orchestrator/")) return yield* Effect.fail(new Error("openPr: branch outside orchestrator/**"));
      const base = yield* githubCall(() => this.gh.getRef(`heads/${this.branch}`));
      const tree = yield* githubCall(() => this.gh.request<{ sha: string }>("POST", this.repoPath("/git/trees"), {
        body: { base_tree: base, tree: pr.files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })) },
      }));
      const who = this.o.committer ?? { name: "shrincs-review-orchestrator[bot]", email: "shrincs-review-orchestrator[bot]@users.noreply.github.com" };
      const message = `${pr.title}\n\nAgent: shrincs-review-orchestrator/${this.o.model}\nTask: none\nSigned-off-by: ${who.name} <${who.email}>\n`;
      const commit = yield* githubCall(() => this.gh.request<{ sha: string }>("POST", this.repoPath("/git/commits"), {
        body: { message, tree: tree.data.sha, parents: [base], author: who, committer: who },
      }));
      yield* githubCall(() => this.gh.request("POST", this.repoPath("/git/refs"), {
        body: { ref: `refs/heads/${pr.branch}`, sha: commit.data.sha },
      }));
      const created = yield* githubCall(() => this.gh.request<{ number: number }>("POST", this.repoPath("/pulls"), {
        body: { title: pr.title, head: pr.branch, base: this.branch, body: pr.body, maintainer_can_modify: false },
      }));
      return created.data.number;
    }));
  }
}
