// Repo-wide validation: schemas, IDs, pins, typed links, cycles, required links, content and quote lints.
// Used by the CLI (REQ-565) and by the hygiene gate on a PR's merged tree.
import { checkPlainWriting, checkPlainWritingAll } from "./plain-writing.ts";
import { checkImplementerContext, type ImplementerContextIndex } from "./implementer-context.ts";
import { validateFollowUps } from "./follow-ups.ts";
import { activeException, validateGovernance } from "./governance.ts";
import { validateThroughput } from "./throughput.ts";
import { indexRepo } from "./graph.ts";
import { err, flag, type Issue } from "./issues.ts";
import { lintContent } from "./lint-content.ts";
import { lintQuotes, type QuotesPolicy } from "./lint-quotes.ts";
import { checkCycles, checkLinks, checkRequiredLinks } from "./links.ts";
import { loadRepo } from "./loader.ts";
import type { RecordCache } from "./record-cache.ts";
import type { PinFrontMatter, PinRef, RecordFile, RepoContent, Tier } from "./model.ts";
import { buildPinMap, checkBaselineCurrent, checkNodePinCitations, checkPinCitations } from "./pins.ts";
import { GENERATED_TASK_ID_FLOOR } from "./ids.ts";
import { loadPolicy, type Policy } from "./policy.ts";
import { nodeKindOf, validateRecord, type RecordKind } from "./schema.ts";

/** Each loaded record with the schema kind it is validated against. */
export function recordsWithKinds(repo: RepoContent): [RecordKind, RecordFile<unknown>][] {
  const out: [RecordKind, RecordFile<unknown>][] = [];
  for (const p of repo.pins) out.push(["baseline-pin", p]);
  for (const t of repo.tasks) out.push(["task", t]);
  for (const b of repo.findings) {
    out.push(["finding", b.finding]);
    for (const r of b.reviews) out.push(["review", r]);
    for (const d of b.decisions) out.push(["decision", d]);
    if (b.withdrawal) out.push(["withdrawal", b.withdrawal]);
  }
  for (const r of repo.reviews) out.push(["review", r]);
  for (const d of repo.decisions) out.push(["decision", d]);
  for (const l of repo.leads) out.push(["lead", l]);
  for (const g of repo.graveyard) out.push(["graveyard", g]);
  for (const n of repo.nodes) {
    const k = nodeKindOf(n.path);
    if (k) out.push([k, n]);
  }
  for (const c of repo.coverage) out.push(["coverage", c]);
  for (const p of repo.people) out.push(["person", p]);
  return out;
}

/** Per-record validation issues already computed while loading (streamChecksWhileLoading). */
export interface PrecheckedRecord {
  schema: Issue[];
  content: Issue[];
  quotes: Issue[];
  subagents: Issue[];
  plainWriting?: Issue[];
  pinCitations?: Issue[];
}

const EMPTY_ISSUES: Issue[] = [];
const EMPTY_PRECHECKED: PrecheckedRecord = {
  schema: EMPTY_ISSUES,
  content: EMPTY_ISSUES,
  quotes: EMPTY_ISSUES,
  subagents: EMPTY_ISSUES,
  plainWriting: EMPTY_ISSUES,
  pinCitations: EMPTY_ISSUES,
};

/**
 * Strip front-matter fields that are only read by per-record checks (validateRecord, subagentFlags, plainWriting,
 * checkNodePinCitations) so cross-record checks keep only what they actually inspect. Must only be called after
 * per-record checks finish.
 */
function compactFrontMatter(kind: RecordKind, raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw as Record<string, unknown>;
  if (kind === "person" || kind === "withdrawal") return {};
  if (kind === "baseline-pin") return raw as Record<string, unknown>;
  const d = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const copy = (k: string) => {
    if (d[k] !== undefined) out[k] = d[k];
  };
  copy("id");
  copy("type");
  copy("baseline");
  if (Array.isArray(d.links)) {
    if (d.links.length > 0) {
      out.links = d.links.map((l) =>
        l && typeof l === "object" && !Array.isArray(l)
          ? { type: (l as Record<string, unknown>).type, target: (l as Record<string, unknown>).target }
          : l,
      );
    }
  } else copy("links");
  // checkNodePinCitations already ran during load; only `implementation` still needs `pins.length > 0` in checkRequiredLinks.
  if (kind === "implementation" && Array.isArray(d.pins) && d.pins.some((p) => p && typeof p === "object")) {
    out.pins = [{}];
  }
  // follow-ups.ts inspects follow_ups on every non-withdrawal/non-person record (including disallowed kinds).
  if (d.follow_ups !== undefined) {
    out.follow_ups = d.follow_ups;
    copy("authors");
    copy("created");
  }
  switch (kind) {
    case "task":
      copy("retired");
      copy("created");
      copy("title");
      break;
    case "finding":
      copy("authors");
      copy("claimed_severity");
      copy("created");
      copy("title");
      copy("claim");
      if (d.agent && typeof d.agent === "object" && !Array.isArray(d.agent)) {
        out.agent = { operator_reviewed: (d.agent as Record<string, unknown>).operator_reviewed };
      }
      break;
    case "review":
      copy("subject");
      copy("created");
      copy("implementer_context");
      break;
    case "decision":
      copy("subject");
      copy("authors");
      copy("kind");
      copy("outcome");
      break;
    case "lead":
      copy("state");
      copy("created");
      copy("title");
      copy("hypothesis");
      copy("from_follow_ups");
      copy("resulting_tasks");
      copy("asker_credit");
      break;
    case "graveyard":
      copy("subject");
      break;
    default:
      break;
  }
  return out;
}

/**
 * A loader `onRecord` hook that keeps memory bounded on a full validation: it runs every per-record check
 * (schema, content lint, quote lint, subagents, finding plain-writing, pin citations) as soon as each record is
 * parsed, drops its body, and compacts its front matter to only the fields cross-record checks read. Pass `results`
 * to validateContent as `prechecked`; the issues and their order are identical to validating the full loaded tree.
 */
export function streamChecksWhileLoading(pins: PinFrontMatter[], policy: Policy) {
  const results = new WeakMap<RecordFile<unknown>, PrecheckedRecord>();
  const pinIssuesByPath = new Map<string, Issue[]>();
  const pinMap = buildPinMap(pins);
  const quotes = policy.quotes as unknown as QuotesPolicy;
  const onRecord = (rec: RecordFile<unknown>, kind: RecordKind | undefined) => {
    if (!kind) return;
    const d = rec.data as { created?: unknown; title?: unknown; baseline?: unknown; pins?: unknown } | undefined;
    const schema = validateRecord(kind, rec);
    const content = lintContent(rec.body, rec.path, policy.contentLint);
    const quoteIss = lintQuotes(rec.body, rec.path, pins, quotes);
    const subagents = subagentFlags(rec);
    const plainWriting =
      kind === "finding"
        ? checkPlainWriting(rec.path, String(d?.created ?? ""), typeof d?.title === "string" ? d.title : "", rec.body)
        : undefined;
    let pinCitations: Issue[] | undefined;
    if (kind !== "baseline-pin" && kind !== "person" && kind !== "withdrawal" && Array.isArray(d?.pins) && d.pins.length > 0) {
      const refs = d.pins.filter((x) => x && typeof x === "object") as PinRef[];
      pinCitations = checkNodePinCitations(rec.path, typeof d.baseline === "string" ? d.baseline : undefined, refs, pinMap);
      if (pinCitations.length > 0) pinIssuesByPath.set(rec.path, pinCitations);
    }
    if (schema.length || content.length || quoteIss.length || subagents.length || (plainWriting && plainWriting.length) || (pinCitations && pinCitations.length)) {
      results.set(rec, {
        schema: schema.length ? schema : EMPTY_ISSUES,
        content: content.length ? content : EMPTY_ISSUES,
        quotes: quoteIss.length ? quoteIss : EMPTY_ISSUES,
        subagents: subagents.length ? subagents : EMPTY_ISSUES,
        plainWriting: plainWriting ? (plainWriting.length ? plainWriting : EMPTY_ISSUES) : undefined,
        pinCitations: pinCitations ? (pinCitations.length ? pinCitations : EMPTY_ISSUES) : EMPTY_ISSUES,
      });
    } else {
      results.set(rec, EMPTY_PRECHECKED);
    }
    rec.body = "";
    rec.data = compactFrontMatter(kind, rec.data);
  };
  return { results, pinIssuesByPath, onRecord };
}

export interface ValidateOptions {
  implementerContext?: ImplementerContextIndex;
  /** Live effective tiers from the Task API (person id → Tier), overriding the governance-only fallback (issue 2890). */
  tiers?: ReadonlyMap<number, Tier>;
  /** Reuse parsed records and per-record check results between calls (a warm gate instance). Output is unchanged. */
  cache?: RecordCache;
  /** Per-record checks already run while loading, for records whose body/front matter were compacted (streamChecksWhileLoading). */
  prechecked?: WeakMap<RecordFile<unknown>, PrecheckedRecord>;
  /** Pin-citation issues already computed during streaming load (keyed by repo-relative path). */
  pinIssuesByPath?: ReadonlyMap<string, Issue[]>;
}

/** All checks over loaded content. Pure apart from `checkBaselineCurrent`'s directory probe. */
export function validateContent(repo: RepoContent, policy: Policy, opts: ValidateOptions = {}): Issue[] {
  const issues: Issue[] = [];
  const cache = opts.cache;
  const quotes = policy.quotes as unknown as QuotesPolicy;
  // With a cache, the pin list keeps its identity while every pin record does, so it can key the quote lint.
  const pins = cache ? cache.stableList("pins", repo.pins.map((p) => p.data)) : repo.pins.map((p) => p.data);
  // Policy sections key the cached checks by content, so a reloaded but unchanged policy still hits.
  const contentKey = cache ? JSON.stringify(policy.contentLint ?? null) : "";
  const quotesKey = cache ? JSON.stringify(quotes ?? null) : "";
  const allRecords = recordsWithKinds(repo);
  for (const [kind, rec] of allRecords) {
    const done = opts.prechecked?.get(rec);
    if (done) {
      issues.push(...done.schema, ...done.content, ...done.quotes);
      continue;
    }
    if (cache) {
      // Per-record checks read only the record and these inputs (records from the cache are frozen and shared).
      issues.push(...cache.checksOf(`schema:${kind}`, rec, [], () => validateRecord(kind, rec)));
      issues.push(...cache.checksOf("content", rec, [contentKey], () => lintContent(rec.body, rec.path, policy.contentLint)));
      issues.push(...cache.checksOf("quotes", rec, [pins, quotesKey], () => lintQuotes(rec.body, rec.path, pins, quotes)));
      continue;
    }
    issues.push(...validateRecord(kind, rec));
    issues.push(...lintContent(rec.body, rec.path, policy.contentLint));
    issues.push(...lintQuotes(rec.body, rec.path, pins, quotes));
  }
  for (const t of repo.tasks) {
    const n = /^TASK-(\d+)$/.exec(String(t.data.id ?? ""));
    if (n && Number(n[1]) > GENERATED_TASK_ID_FLOOR) {
      issues.push(err(t.path, "task.id-range", `task IDs above TASK-${GENERATED_TASK_ID_FLOOR} are reserved for tasks the Task API generates`));
    }
  }
  // Non-finding reviews/decisions must not sit at the top level for findings (§3 REV-, DEC-).
  // Authoritative DEC-* decisions may only be authored by roster maintainers (REQ-701 / governance).
  const maintainerIds = new Set(repo.governance.maintainers.map((m) => m.id));
  const checkDecisionAuthor = (d: RecordFile<{ authors?: unknown }>) => {
    const authors = Array.isArray(d.data.authors) ? d.data.authors : [];
    if (authors.length === 0 || !authors.every((a) => typeof a === "number" && maintainerIds.has(a))) {
      issues.push(err(d.path, "decision.maintainer-author", "decision records must be authored only by maintainers in governance/maintainers.yaml"));
    }
  };
  for (const d of repo.decisions) {
    if (typeof d.data.subject === "string" && d.data.subject.startsWith("FND-")) {
      issues.push(err(d.path, "decision.subject-dir", "finding decisions live in findings/<FND-id>/decisions/"));
    }
    checkDecisionAuthor(d);
  }
  for (const b of repo.findings) {
    for (const d of b.decisions) checkDecisionAuthor(d);
  }
  // OQ-15 (§3.4.2): high/critical claims by a T1 finder need operator_reviewed: yes. Live API effective tiers
  // (`opts.tiers`) take precedence so computed T2/T3 finders are not blocked (issue 2890); otherwise maintainers are
  // T3 and active governance eligibility exceptions apply (default T1; expired exceptions fall back, ADR 0019).
  // A live T0 is treated like T1 here: only T2 and above lift the requirement.
  const today = new Date();
  const tierOf = new Map(repo.governance.exceptions.filter((t) => activeException(repo.governance, t.id, today) === t).map((t) => [t.id, t.tier]));
  for (const b of repo.findings) {
    const f = b.finding.data;
    const finder = f.authors?.[0];
    const finderTier = finder === undefined ? undefined : (opts.tiers?.get(finder) ?? (maintainerIds.has(finder) ? "T3" : tierOf.get(finder)) ?? "T1");
    if ((f.claimed_severity === "high" || f.claimed_severity === "critical") && (finderTier === "T1" || finderTier === "T0") && f.agent?.operator_reviewed !== true) {
      issues.push(err(b.finding.path, "finding.operator-review", "high/critical claims by a T1 finder need agent.operator_reviewed: true (OQ-15)"));
    }
  }
  for (const [, rec] of allRecords) issues.push(...(opts.prechecked?.get(rec)?.subagents ?? subagentFlags(rec)));
  if (opts.prechecked) {
    for (const b of repo.findings) {
      const done = opts.prechecked.get(b.finding)?.plainWriting;
      if (done) issues.push(...done);
      else {
        const f = b.finding.data as { created?: unknown; title?: unknown };
        issues.push(...checkPlainWriting(b.finding.path, String(f.created ?? ""), typeof f.title === "string" ? f.title : "", b.finding.body));
      }
    }
  } else {
    issues.push(...checkPlainWritingAll(repo));
  }
  issues.push(...validateGovernance(repo.governance));
  issues.push(...validateThroughput(policy, repo.governance));
  issues.push(...checkBaselineCurrent(repo));
  const index = indexRepo(repo);
  issues.push(...index.issues);
  if (opts.pinIssuesByPath) {
    for (const n of index.nodes.values()) {
      if (n.type === "baseline-pin") continue;
      const pinIss = opts.pinIssuesByPath.get(n.path);
      if (pinIss) issues.push(...pinIss);
    }
  } else {
    issues.push(...checkPinCitations(repo, index));
  }
  {
    const { issues: linkIssues, links } = checkLinks(index, policy);
    issues.push(...linkIssues);
    issues.push(...checkCycles(links, policy, index));
    issues.push(...checkRequiredLinks(index, links));
  }
  issues.push(...validateFollowUps(repo, policy, index, opts.cache));
  issues.push(...checkImplementerContext(repo, opts.implementerContext));
  return issues;
}

/**
 * Protocol 6.5 (ADR 0024): every model listed in `agent.subagents` gets a Method entry in the body saying what it
 * checked and whether the declaring agent verified or overruled it. Matching free text is fuzzy, so a model name
 * missing from the body only raises a flag (a label), never a CI failure.
 */
export function checkSubagentsDescribed(repo: RepoContent, prechecked?: WeakMap<RecordFile<unknown>, PrecheckedRecord>): Issue[] {
  const out: Issue[] = [];
  for (const [, rec] of recordsWithKinds(repo)) out.push(...(prechecked?.get(rec)?.subagents ?? subagentFlags(rec)));
  return out;
}

/** checkSubagentsDescribed for one record. */
function subagentFlags(rec: RecordFile<unknown>): Issue[] {
  const subs = (rec.data as { agent?: { subagents?: unknown } } | undefined)?.agent?.subagents;
  if (!Array.isArray(subs)) return [];
  const out: Issue[] = [];
  const body = rec.body.toLowerCase();
  for (const s of subs) {
    const model = (s as { model?: unknown } | null)?.model;
    if (typeof model !== "string" || model.trim() === "") continue; // the schema reports it
    // A routed ID (`openai/gpt-6.1-sol`) counts as mentioned when its last segment is.
    const full = model.trim().toLowerCase();
    const last = full.split("/").filter(Boolean).pop() ?? full;
    if (!body.includes(full) && !body.includes(last)) {
      out.push(flag(rec.path, "agent.subagent-undescribed", `subagent model "${model}" is not mentioned in the body: say what it checked and whether you verified or overruled it (protocol 6.5)`));
    }
  }
  return out;
}

/** Load policy and repo from disk and validate. Malformed files are reported, not thrown. */
export function validateRepo(root: string, opts: ValidateOptions = {}): { repo: RepoContent; issues: Issue[] } {
  const issues: Issue[] = [];
  const policy = loadPolicy(root);
  const repo = loadRepo(root, issues);
  issues.push(...validateContent(repo, policy, opts));
  return { repo, issues };
}
