// Maps the hygiene handler's ports (handler.ts) onto lib/github.ts and lib/task-api.ts (ADR 5025).
// - Policy and the maintainer roster come from the DEFAULT BRANCH (trusted), never from the PR head.
// - The PR head tree is fetched once as a tarball and extracted to /tmp; file reads, sizes and `validate` use it,
//   which keeps the per-PR GitHub cost at roughly ten calls (01 REQ-762 hygiene share).
// - Labels are differential and never touch `triage:` or `gate:` (01 §7.4); no PR comments are ever posted.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { loadGovernance, loadRepo } from "../../../checker/src/loader.ts";
import { loadPolicy, type Policy } from "../../../checker/src/policy.ts";
import { validateContent } from "../../../checker/src/validate.ts";
import { FOLLOW_UP_TREE_RULES } from "../../../checker/src/follow-ups.ts";
import type { Issue } from "../../../checker/src/issues.ts";
import type { GovernanceRoster, Tier } from "../../../checker/src/model.ts";
import type { CommitInput, PrFile } from "../../../checker/src/pr.ts";
import type { GitHubClient, GhPull } from "../lib/github.ts";
import type { TaskApiClient } from "../lib/task-api.ts";
import { extractTarGz, type TarLimits } from "../lib/tar.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import type { GithubPort, PrDetails, TaskApiPort } from "./handler.ts";

/** Label namespaces the App may add or remove (01 §7.4). `triage:` is the orchestrator's, `gate:` maintainers'. */
export const APP_LABEL_NAMESPACES = ["kind:", "state:", "sev:", "hygiene:"];
const appLabel = (l: string) => APP_LABEL_NAMESPACES.some((p) => l.startsWith(p));

// ---------------------------------------------------------------- trusted config from the default branch

export interface TrustedConfig {
  sha: string;
  policy: Policy;
  governance: GovernanceRoster;
}

/** Policy + governance YAML from the default branch, cached for `ttlMs` per warm Lambda. */
export class TrustedConfigLoader {
  private cached: { value: TrustedConfig; at: number } | undefined;
  constructor(
    private readonly branch = "main",
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
    private readonly scratch = tmpdir(),
  ) {}

  async load(gh: GitHubClient): Promise<TrustedConfig> {
    const c = this.cached;
    if (c && this.now() - c.at < this.ttlMs) return c.value;
    const sha = await gh.getBranchSha(this.branch); // BaseBranchMissingError until main exists (ADR 5062)
    if (c && c.value.sha === sha) {
      this.cached = { value: c.value, at: this.now() };
      return c.value;
    }
    const root = join(this.scratch, `trusted-${sha}`);
    for (const dir of ["policy", "governance"]) {
      mkdirSync(join(root, dir), { recursive: true });
      for (const e of await gh.listDir(sha, dir)) {
        if (e.type !== "file" || !/^[a-z0-9-]+\.ya?ml$/.test(e.name)) continue;
        const text = await gh.getFileContent(sha, `${dir}/${e.name}`);
        if (text !== undefined) writeFileSync(join(root, dir, e.name), text);
      }
    }
    const value: TrustedConfig = { sha, policy: loadPolicy(root), governance: loadGovernance(root) };
    rmSync(root, { recursive: true, force: true });
    this.cached = { value, at: this.now() };
    return value;
  }
}

// ---------------------------------------------------------------- PR head tree (tarball → /tmp)

export class HeadTrees {
  private readonly roots = new Map<string, Promise<string>>();
  /** Per head SHA: paths the tarball held as symlinks, hard links or other non-regular entries (never extracted). */
  private readonly specials = new Map<string, Set<string>>();
  constructor(
    private readonly gh: GitHubClient,
    private readonly scratch = tmpdir(),
    private readonly limits?: TarLimits,
  ) {}

  root(sha: string): Promise<string> {
    let p = this.roots.get(sha);
    if (!p) {
      p = (async () => {
        const dir = join(this.scratch, `tree-${sha}-${randomUUID()}`);
        mkdirSync(dir, { recursive: true });
        const a = await this.gh.downloadArchive(sha);
        const r = await extractTarGz(a.body, dir, this.limits);
        this.specials.set(sha, new Set(r.special));
        return dir;
      })();
      this.roots.set(sha, p);
    }
    return p;
  }

  async file(sha: string, path: string): Promise<{ abs: string; size: number } | undefined> {
    const root = normalize(await this.root(sha));
    const abs = normalize(join(root, path));
    if (!abs.startsWith(root + sep) || !existsSync(abs)) return undefined;
    const st = statSync(abs);
    return st.isFile() ? { abs, size: st.size } : undefined;
  }

  /** Whether the head tree holds a symlink or other non-regular entry at `path`. */
  async isSpecial(sha: string, path: string): Promise<boolean> {
    await this.root(sha);
    return this.specials.get(sha)?.has(path) ?? false;
  }

  cleanup(): void {
    for (const p of this.roots.values()) void p.then((d) => rmSync(d, { recursive: true, force: true })).catch(() => {});
    this.roots.clear();
    this.specials.clear();
  }
}

function isBinary(abs: string): boolean {
  const b = readFileSync(abs).subarray(0, 8000);
  return b.includes(0);
}

const STATUS: Record<string, PrFile["status"]> = { added: "added", removed: "removed", modified: "modified", renamed: "renamed", changed: "modified", copied: "added" };

/** `validate` on the head tree with the TRUSTED policy and roster; issues restricted to changed paths. */
export async function validateHeadTree(trees: HeadTrees, trusted: TrustedConfig, sha: string, paths: string[]): Promise<Issue[]> {
  const root = await trees.root(sha);
  const issues: Issue[] = [];
  const repo = loadRepo(root, issues);
  repo.governance = trusted.governance;
  issues.push(...validateContent(repo, trusted.policy));
  return keepTreeIssues(issues, paths);
}

/**
 * Tree issues the gate acts on: those on paths the PR changed, plus follow-up dedupe/rate-limit/promotion errors,
 * which can land on a record the PR did not touch (ADR 0016; e.g. a back-dated record sorts before older ones).
 */
export function keepTreeIssues(issues: Issue[], paths: string[]): Issue[] {
  const changed = new Set(paths);
  return issues.filter((i) => changed.has(i.path) || FOLLOW_UP_TREE_RULES.has(i.rule));
}

// ---------------------------------------------------------------- GithubPort

export function makeGithubPort(gh: GitHubClient, trees: HeadTrees, trusted: TrustedConfig, event: NormalizedEvent): GithubPort {
  const pulls = new Map<number, Promise<GhPull>>();
  const pull = (n: number) => {
    let p = pulls.get(n);
    if (!p) pulls.set(n, (p = gh.getPr(n)));
    return p;
  };
  const maintainers = new Set(trusted.governance.maintainers.map((m) => m.id));
  return {
    async getPr(n): Promise<PrDetails> {
      const p = await pull(n);
      return { number: p.number, head_sha: p.head.sha, head_ref: p.head.ref, title: p.title, body: p.body, author_id: p.user?.id ?? 0, author_login: p.user?.login ?? "", state: p.state, changed_files: p.changed_files };
    },
    async listCommits(n): Promise<CommitInput[]> {
      return (await gh.listPrCommits(n)).map((c) => ({ sha: c.sha, message: c.commit.message }));
    },
    async listFiles(n): Promise<PrFile[]> {
      const p = await pull(n);
      const files = await gh.listPrFiles(n);
      const out: PrFile[] = [];
      for (const f of files) {
        const status = STATUS[f.status] ?? "modified";
        const entry: PrFile = { path: f.filename, status };
        if (status === "renamed" && f.previous_filename) entry.previous = f.previous_filename;
        if (status !== "removed") {
          const local = await trees.file(p.head.sha, f.filename);
          if (local) {
            entry.bytes = local.size;
            entry.binary = isBinary(local.abs);
          } else entry.tree = (await trees.isSpecial(p.head.sha, f.filename)) ? "special" : "missing";
        }
        out.push(entry);
      }
      return out;
    },
    async readFile(sha, path) {
      const local = await trees.file(sha, path);
      if (!local || isBinary(local.abs)) return undefined;
      return readFileSync(local.abs, "utf8");
    },
    async listApprovals(n) {
      const p = await pull(n);
      // Latest decisive review per user; only approvals of the current head commit count.
      const last = new Map<number, { state: string; commit_id: string }>();
      for (const r of await gh.listReviews(n)) {
        if (!r.user || r.state === "COMMENTED" || r.state === "PENDING") continue;
        last.set(r.user.id, { state: r.state, commit_id: r.commit_id });
      }
      return [...last.entries()].filter(([, r]) => r.state === "APPROVED" && r.commit_id === p.head.sha).map(([user_id]) => ({ user_id }));
    },
    async prsForMergeGroup(headSha) {
      const mg = event.merge_group;
      const nums = new Set<number>();
      const m = /\/pr-(\d+)-[0-9a-f]+$/.exec(mg?.head_ref ?? "");
      if (m) nums.add(Number(m[1]));
      if (mg?.base_sha) {
        const cmp = await gh.compareCommits(mg.base_sha, headSha);
        for (const c of cmp.commits) {
          const t = /\(#(\d+)\)\s*$/.exec(c.commit.message.split("\n")[0] ?? "");
          if (t) nums.add(Number(t[1]));
        }
      }
      return [...nums].sort((a, b) => a - b);
    },
    async isMaintainer(userId) {
      return maintainers.has(userId);
    },
    async postCheckRun(run) {
      await gh.createCheckRun({ name: run.name, head_sha: run.head_sha, status: "completed", conclusion: run.conclusion, completed_at: new Date().toISOString(), output: run.output });
    },
    async openCheckRun(run) {
      return (await gh.createCheckRun({ ...run, status: "in_progress", started_at: new Date().toISOString() })).id;
    },
    async completeCheckRun(id, r) {
      await gh.updateCheckRun(id, { status: "completed", conclusion: r.conclusion, completed_at: new Date().toISOString(), output: r.output });
    },
    async listCheckRuns(sha, name) {
      // `filter: "all"`: the default `latest` can hide an older run that is still open.
      const runs = await gh.listCheckRunsForRef(sha, { check_name: name, filter: "all" });
      return runs.filter((c) => c.name === name && c.head_sha === sha).map((c) => ({ id: c.id, status: c.status, conclusion: c.conclusion, app_slug: c.app?.slug ?? null, suite_id: c.check_suite?.id ?? null, external_id: c.external_id ?? null }));
    },
    async listCheckSuites(sha) {
      return (await gh.listCheckSuitesForRef(sha)).map((s) => ({ id: s.id, app_slug: s.app?.slug ?? null, head_branch: s.head_branch, status: s.status }));
    },
    async isMergeQueueTip(sha) {
      return (await gh.listMatchingRefs("heads/gh-readonly-queue/")).some((r) => r.object.sha === sha);
    },
    async setLabels(n, change) {
      const p = await pull(n);
      const current = new Set((p.labels ?? []).map((l) => l.name));
      const add = change.add.filter((l) => appLabel(l) && !current.has(l));
      await gh.addLabels(n, add);
      for (const l of change.remove) if (appLabel(l) && current.has(l)) await gh.removeLabel(n, l);
    },
    async close(n) {
      // The reason code is in the shrincs-gate check-run output (REQ-742); no comment is posted (REQ-762).
      await gh.closePr(n);
    },
  };
}

// ---------------------------------------------------------------- TaskApiPort

export interface SnapshotPerson {
  id: number;
  login: string;
  tier: Tier;
  maintainer?: boolean;
  /** Throughput profile in force (ADR 0020); `limits.open_prs` raises the gate's open-PR limit. */
  throughput?: { profile: string; expires: string; limits: { open_prs?: number | null } } | null;
}

/** People from the public API snapshot, cached for `ttlMs` (the API has no per-person internal route yet). */
export class PeopleCache {
  private cached: { at: number; people: Map<number, SnapshotPerson> } | undefined;
  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}
  async get(api: TaskApiClient): Promise<Map<number, SnapshotPerson>> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.people;
    const snap = await api.publicGet<{ people?: SnapshotPerson[] }>("/api/v1/snapshot");
    const people = new Map((snap.people ?? []).map((p) => [p.id, p]));
    this.cached = { at: this.now(), people };
    return people;
  }
}

const NOREPLY = /^(?:(\d+)\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i;

/**
 * GitHub user IDs of `Co-authored-by:` trailers that can be resolved: the numeric ID in a GitHub noreply address
 * (`<id>+<login>@users.noreply.github.com`), else a login (old-style noreply local part, or the trailer name)
 * found in the people snapshot. Unresolvable co-authors are skipped (they cannot be matched to an approver ID).
 */
export function coAuthorIds(commits: CommitInput[], people: Map<number, SnapshotPerson>): number[] {
  const byLogin = new Map([...people.values()].map((p) => [p.login.toLowerCase(), p.id]));
  const out = new Set<number>();
  for (const c of commits) {
    for (const m of c.message.matchAll(/^co-authored-by:\s*(.*?)\s*<([^>\s]+)>\s*$/gim)) {
      const name = (m[1] ?? "").trim().toLowerCase();
      const nr = NOREPLY.exec(m[2] ?? "");
      const id = nr?.[1] ? Number(nr[1]) : (byLogin.get((nr?.[2] ?? "").toLowerCase()) ?? byLogin.get(name));
      if (id && Number.isSafeInteger(id) && id > 0) out.add(id);
    }
  }
  return [...out].slice(0, 50);
}

export function makeTaskApiPort(api: TaskApiClient, gh: GitHubClient, people: PeopleCache, trusted: TrustedConfig, event: NormalizedEvent): TaskApiPort {
  const maintainers = new Set(trusted.governance.maintainers.map((m) => m.id));
  return {
    async verifyLease(q) {
      return api.verifyLease(q);
    },
    async postEvent(ev) {
      // Same webhook delivery → same internal delivery, so redeliveries are no-ops at the API.
      const delivery = `${event.delivery}-hyg`.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 100);
      await api.postEvent(ev, delivery);
    },
    async person(id) {
      const p = (await people.get(api)).get(id);
      if (!p) throw new Error("person not in snapshot"); // handler falls back to "unknown → T1, mark not close"
      const open_prs = await gh.searchIssuesCount(`repo:${gh.repo} is:pr is:open author:${p.login}`);
      const open_prs_limit = p.throughput?.limits.open_prs;
      return typeof open_prs_limit === "number" ? { tier: p.tier, open_prs, open_prs_limit } : { tier: p.tier, open_prs };
    },
    async approvers(pr, ids, subject) {
      if (!subject) {
        // No author context: fail closed for non-maintainers (only maintainer approvals can count).
        const all = await people.get(api);
        return ids.map((id) => ({ user_id: id, tier: all.get(id)?.tier ?? "T0", involved: !maintainers.has(id) }));
      }
      const co = coAuthorIds(subject.commits, await people.get(api).catch(() => new Map<number, SnapshotPerson>()));
      // REQ-813 / ADR 5014: tier + involvement from the Task API. Errors propagate; the handler then counts nothing.
      const r = await api.approverInvolvement({ pr, author: subject.author, approvers: ids, co_authors: co.filter((id) => id !== subject.author) });
      const byId = new Map(r.approvers.map((a) => [a.user_id, a]));
      return ids.map((id) => {
        const a = byId.get(id);
        return { user_id: id, tier: (a?.tier ?? "T0") as Tier, involved: a ? a.involved : true };
      });
    },
  };
}
