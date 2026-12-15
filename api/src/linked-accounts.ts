// Linked accounts (REQ-593 rings/clusters, REQ-596 independence violations, REQ-204 conflicts register). One source for
// settlement (a linked reviewer's own review payout is withheld) and derivation (a linked reviewer's review does not
// count toward quorum, `DeriveContext.notCounted`).
import type { RepoContent } from "@shrincs/checker";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Ctx } from "./context.ts";
import { clusters } from "./controls.ts";
import { runSqlRead } from "./sqlite-reads.ts";

export const SECOND_ACCOUNT_RE = /\bsecond account of\s+@?([A-Za-z0-9-]+)\b/i;

export interface LinkedAccounts {
  /** Number of directed (a, b) links. Zero means no review is ever excluded for a link. */
  readonly size: number;
  /** Whether `a` is linked to `b`. Cluster and second-account links hold both ways; a violation row holds reviewer to author. */
  linked(a: number, b: number): boolean;
}

/**
 * Directed account links from the live database and the given repo content:
 * - every pair of members of a flagged cluster (`controls` scope `cluster:*`), both ways;
 * - every (reviewer, author) pair of a `review_history` row with `violation = 1`, reviewer to author only;
 * - every `governance/conflicts.yaml` entry whose relationship reads "second account of @login", both ways.
 * Built fresh on each call: the inputs change between imports (a maintainer flags a cluster, an outcome event records
 * a violation), so a caller that wants a cache scopes it to one derivation or settlement pass.
 */
export function linkedAccounts(ctx: Ctx, repo: RepoContent | null = ctx.repo): LinkedAccounts {
  const pairs = new Set<string>();
  const linkBoth = (a: number, b: number) => {
    if (a !== b && Number.isInteger(a) && Number.isInteger(b)) {
      pairs.add(`${a}|${b}`);
      pairs.add(`${b}|${a}`);
    }
  };
  for (const members of clusters(ctx)) {
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        linkBoth(members[i]!, members[j]!);
      }
    }
  }
  const violations = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ reviewer: number; author: number }>`
        SELECT DISTINCT reviewer, author FROM review_history WHERE violation = 1`;
    }),
  );
  for (const v of violations) {
    if (v.reviewer !== v.author) pairs.add(`${v.reviewer}|${v.author}`);
  }
  const conflicts = [...(ctx.governance.conflicts ?? []), ...(repo?.governance?.conflicts ?? [])];
  if (conflicts.some((c) => SECOND_ACCOUNT_RE.test(c.relationship ?? ""))) {
    const idByLogin = new Map<string, number>();
    for (const p of repo?.people ?? []) {
      const d = p.data as { id?: unknown; login?: unknown };
      if (typeof d.id === "number" && typeof d.login === "string") idByLogin.set(d.login.toLowerCase(), d.id);
    }
    for (const oa of ctx.governance.org_admins ?? []) idByLogin.set(oa.login.toLowerCase(), oa.id);
    for (const m of ctx.governance.maintainers ?? []) idByLogin.set(m.login.toLowerCase(), m.id);
    const dbPeople = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: number; login: string }>`SELECT id, login FROM people`;
      }),
    );
    for (const p of dbPeople) idByLogin.set(p.login.toLowerCase(), p.id);
    for (const c of conflicts) {
      const m = SECOND_ACCOUNT_RE.exec(c.relationship ?? "");
      if (!m) continue;
      const a = typeof c.id === "number" ? c.id : (c.login ? idByLogin.get(c.login.toLowerCase()) : undefined);
      const b = idByLogin.get(m[1]!.toLowerCase());
      if (a !== undefined && b !== undefined) linkBoth(a, b);
    }
  }
  return { size: pairs.size, linked: (a, b) => pairs.has(`${a}|${b}`) };
}

interface ReviewSubject {
  reviewer: number;
  subjectAuthors: readonly number[];
}

const reviewSubjectIndexes = new WeakMap<RepoContent, Map<string, ReviewSubject>>();

const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => typeof x === "number") : []);

/**
 * Review ID -> (reviewer, authors of the record it reviews), over the finding bundles and the non-finding reviews of
 * graph nodes, graveyard records and leads. Cached per repo object: an import replaces the object, so the index never
 * outlives the content it was built from.
 */
function reviewSubjectIndex(repo: RepoContent): Map<string, ReviewSubject> {
  const cached = reviewSubjectIndexes.get(repo);
  if (cached) return cached;
  const index = new Map<string, ReviewSubject>();
  for (const b of repo.findings) {
    const authors = numbers(b.finding.data.authors);
    for (const r of b.reviews) index.set(String(r.data.id), { reviewer: numbers(r.data.authors)[0] ?? 0, subjectAuthors: authors });
  }
  const authorsById = new Map<string, number[]>();
  for (const rec of [...repo.nodes, ...repo.graveyard, ...repo.leads] as { data: { id?: unknown; authors?: unknown } }[]) {
    if (typeof rec.data.id === "string") authorsById.set(rec.data.id, numbers(rec.data.authors));
  }
  for (const r of repo.reviews) {
    const id = String(r.data.id);
    if (index.has(id)) continue;
    index.set(id, { reviewer: numbers(r.data.authors)[0] ?? 0, subjectAuthors: authorsById.get(String(r.data.subject)) ?? [] });
  }
  reviewSubjectIndexes.set(repo, index);
  return index;
}

/**
 * `DeriveContext.notCounted` for linked accounts: a review is not counted ("linked-account") when its reviewer is
 * linked to any author of the record it reviews. The link set is read once, on first use; with no links the review
 * index is never built and every review keeps its classification.
 */
export function linkedAccountNotCounted(ctx: Ctx, repo: RepoContent | null = ctx.repo): (reviewId: string) => string | undefined {
  let links: LinkedAccounts | undefined;
  return (reviewId) => {
    links ??= linkedAccounts(ctx, repo);
    if (links.size === 0 || !repo) return undefined;
    const r = reviewSubjectIndex(repo).get(reviewId);
    if (!r) return undefined;
    return r.subjectAuthors.some((a) => links!.linked(r.reviewer, a)) ? "linked-account" : undefined;
  };
}
