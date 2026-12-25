// `unverified: true` on maintainer/badge entries marks values awaiting owner confirmation (ADR 0006).
// Governance roster YAML (governance/*.yaml): maintainers, badge grants, eligibility exceptions, conflicts register.
import { parse as parseYaml } from "yaml";
import { array, bool, checkControlChars, date, int, object, oneOf, opt, req, str, type VCtx } from "./fields.ts";
import { err, type Issue } from "./issues.ts";
import {
  BUG_CREDIT_GRADES, BUG_CREDIT_KINDS, BUG_CREDIT_LEGACY_CUTOFF, BUG_CREDIT_LEGACY_SEVERITIES, GHSA_ID_RE, TIERS,
  type BugCreditEntry, type BugCreditKind, type GovernanceRoster, type Implementer, type TierException, type TrustedReporter, type UnrankedAccount,
} from "./model.ts";

const LOGIN = str;

const SPECS = {
  maintainers: object({ id: req(int(1)), login: req(LOGIN), since: req(date), reason: req(str), granted_by: req(str), unverified: opt(bool) }, { closed: true }),
  badges: object(
    { id: req(int(1)), login: req(LOGIN), path: req(int(1, 4)), reason: req(str), granted_by: req(str), date: req(date), revoked: opt(date), unverified: opt(bool) },
    { closed: true },
  ),
  exceptions: object(
    {
      id: req(int(1)), login: req(LOGIN), tier: req(oneOf(TIERS)), reason: req(str), issue: req(int(1)),
      granted_by: req(str), granted_at: req(date), expires: req(date),
    },
    { closed: true },
  ),
  conflicts: object(
    { id: opt(int(1)), login: opt(LOGIN), name: opt(str), relationship: req(str), source: req(str), date: req(date) },
    { closed: true },
  ),
  implementers: object(
    {
      id: req(int(1)), login: req(LOGIN), scope: req(array(str)), affiliation: req(str), granted_by: req(str),
      granted_at: req(date), expires: req(date),
    },
    { closed: true },
  ),
  org_admins: object(
    { id: req(int(1)), login: req(LOGIN), role: req(oneOf(["owner", "admin"])), source: req(str), date: req(date) },
    { closed: true },
  ),
  trusted_reporters: object(
    { id: req(int(1)), login: req(LOGIN), reason: req(str), granted_by: req(str), granted_at: req(date), expires: req(date) },
    { closed: true },
  ),
  unranked: object(
    { id: req(int(1)), login: req(LOGIN), reason: req(str), granted_by: req(str), date: req(date) },
    { closed: true },
  ),
} as const;

export function validateGovernance(g: GovernanceRoster): Issue[] {
  const out: Issue[] = [];
  for (const [key, v] of Object.entries(SPECS) as [keyof GovernanceRoster, (typeof SPECS)[keyof typeof SPECS]][]) {
    const c: VCtx = { path: `governance/${key.replace("_", "-")}.yaml`, out };
    const list = g[key] as unknown;
    if ((key === "implementers" || key === "org_admins" || key === "trusted_reporters" || key === "unranked") && list === undefined) continue; // optional (ADR 0025; F10 list; trusted reporters; unranked team list)
    checkControlChars(list, c, key);
    array(v)(list, c, key);
    if (key === "exceptions" && Array.isArray(list)) out.push(...exceptionIssues(list as TierException[], c.path));
    if (key === "implementers" && Array.isArray(list)) {
      out.push(...implementerIssues(list as Implementer[], c.path));
      // No deciding role (ADR 0025): an implementer is never also a maintainer or an active badge holder.
      const deciding = new Set([...g.maintainers.map((m) => m.id), ...g.badges.filter((b) => !b.revoked).map((b) => b.id)]);
      (list as Implementer[]).forEach((e, i) => {
        if (e && deciding.has(e.id)) out.push(err(c.path, "governance.implementer-deciding-role", `implementers[${i}]: id ${e.id} is a maintainer or badge holder; implementers hold no deciding role`));
      });
    }
    if (key === "conflicts" && Array.isArray(list)) {
      list.forEach((e: Record<string, unknown>, i) => {
        if (e && e.id === undefined && e.login === undefined && e.name === undefined) {
          out.push(err(c.path, "governance.conflict-party", `conflicts[${i}]: needs an id, login or name`));
        }
        // A login can be renamed and the old one taken by someone else; the exclusion follows the numeric id.
        if (e && e.login !== undefined && e.id === undefined) {
          out.push(err(c.path, "governance.conflict-login-without-id", `conflicts[${i}]: an entry with a login needs the account's numeric id`));
        }
      });
    }
    if (key === "trusted_reporters" && Array.isArray(list)) {
      out.push(...trustedReporterIssues(list as TrustedReporter[], g, c.path));
    }
    if (key === "unranked" && Array.isArray(list)) {
      const seen = new Set<number>();
      const maintainers = new Set((g.maintainers ?? []).map((m) => m.login));
      (list as UnrankedAccount[]).forEach((e, i) => {
        if (!e || typeof e.id !== "number") return;
        if (seen.has(e.id)) out.push(err(c.path, "governance.unranked-duplicate", `unranked[${i}]: id ${e.id} already has an entry`));
        else seen.add(e.id);
        if (typeof e.granted_by === "string" && e.granted_by.trim() !== "" && !maintainers.has(e.granted_by)) {
          out.push(err(c.path, "governance.unranked-maintainer", `unranked[${i}].granted_by: "${e.granted_by}" is not a maintainer in governance/maintainers.yaml`));
        }
      });
    }
  }
  out.push(...validateBugCredits(g));
  return out;
}

const BUG_CREDIT_FIELDS = new Set(["issue", "reporter", "login", "kind", "severity", "advisory", "pr", "reason", "granted_by", "granted_at"]);

/**
 * Dedupe key and ledger subject of a bug credit (points-11): `ISSUE-<issue>` for bug/feature, the advisory ID for
 * security. Only the original reporter is credited, once: the validator rejects a second entry with the same subject
 * (whoever the reporter) and a second entry naming the same issue number under any kind.
 */
export function bugCreditSubject(e: Pick<BugCreditEntry, "kind" | "issue" | "advisory">): string {
  return e.kind === "security" ? String(e.advisory) : `ISSUE-${e.issue}`;
}

/** Rules bug-credit.*: platform bug, workflow feature and platform security report credits in governance/bug-credits.yaml. */
export function validateBugCredits(g: GovernanceRoster): Issue[] {
  const out: Issue[] = [];
  const path = "governance/bug-credits.yaml";
  const list = g.bug_credits as unknown;
  if (list === undefined) return out;
  const c: VCtx = { path, out };
  checkControlChars(list, c, "bug_credits");
  if (!Array.isArray(list)) {
    out.push(err(path, "bug-credit.shape", "bug_credits: must be a list"));
    return out;
  }
  const maintainers = new Set((g.maintainers ?? []).map((m) => m.login));
  /** First entry for each subject, and for each issue number under any kind (one credit per report). */
  const seen = new Map<string, number>();
  const seenIssue = new Map<number, number>();
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const grades = BUG_CREDIT_GRADES as readonly string[];
  const legacy = BUG_CREDIT_LEGACY_SEVERITIES as readonly string[];
  /** Latest valid granted_at so far, for bug-credit.order (no backdating: entries are appended in date order). */
  let latest: { day: string; i: number } | undefined;
  list.forEach((raw: unknown, i) => {
    const prefix = `bug_credits[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      out.push(err(path, "bug-credit.shape", `${prefix}: must be a mapping`));
      return;
    }
    const e = raw as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      if (!BUG_CREDIT_FIELDS.has(k)) out.push(err(path, "bug-credit.unknown-field", `${prefix}.${k}: is not a known field`));
    }
    const kind = typeof e.kind === "string" && (BUG_CREDIT_KINDS as readonly string[]).includes(e.kind) ? (e.kind as BugCreditKind) : undefined;
    if (kind === undefined) out.push(err(path, "bug-credit.kind", `${prefix}.kind: must be one of ${BUG_CREDIT_KINDS.join(", ")}`));
    const security = kind === "security";
    const issuePresent = e.issue !== undefined && e.issue !== null;
    const validIssue = typeof e.issue === "number" && Number.isInteger(e.issue) && e.issue >= 1;
    if (issuePresent ? !validIssue : !security) out.push(err(path, "bug-credit.issue", `${prefix}.issue: must be a positive integer`));
    const validReporter = typeof e.reporter === "number" && Number.isInteger(e.reporter) && e.reporter >= 1;
    if (!validReporter) out.push(err(path, "bug-credit.reporter", `${prefix}.reporter: must be a positive integer`));
    if (e.login !== undefined && e.login !== null && (typeof e.login !== "string" || e.login.trim() === "")) {
      out.push(err(path, "bug-credit.login", `${prefix}.login: must be a non-empty string`));
    }
    const advisoryPresent = e.advisory !== undefined && e.advisory !== null;
    const validAdvisory = typeof e.advisory === "string" && GHSA_ID_RE.test(e.advisory);
    if (security && !validAdvisory) {
      out.push(err(path, "bug-credit.advisory", `${prefix}.advisory: kind security needs a GitHub advisory ID (GHSA-xxxx-xxxx-xxxx)`));
    } else if (kind !== undefined && !security && advisoryPresent) {
      out.push(err(path, "bug-credit.advisory", `${prefix}.advisory: only allowed when kind is security`));
    }
    const validDate = typeof e.granted_at === "string" && DAY_RE.test(e.granted_at) && !Number.isNaN(Date.parse(`${e.granted_at}T00:00:00Z`));
    if (typeof e.severity !== "string" || !(grades.includes(e.severity) || legacy.includes(e.severity))) {
      out.push(err(path, "bug-credit.severity", `${prefix}.severity: must be one of ${BUG_CREDIT_GRADES.join(", ")}`));
    } else if (legacy.includes(e.severity)) {
      if (security) {
        out.push(err(path, "bug-credit.severity", `${prefix}.severity: security credits use ${BUG_CREDIT_GRADES.join(", ")}`));
      } else if (validDate && (e.granted_at as string) >= BUG_CREDIT_LEGACY_CUTOFF) {
        out.push(err(path, "bug-credit.severity", `${prefix}.severity: "${e.severity}" is a legacy grade, only valid for entries granted before ${BUG_CREDIT_LEGACY_CUTOFF}; use one of ${BUG_CREDIT_GRADES.join(", ")}`));
      }
    }
    if (e.pr !== undefined && e.pr !== null && (typeof e.pr !== "number" || !Number.isInteger(e.pr) || e.pr < 1)) {
      out.push(err(path, "bug-credit.pr", `${prefix}.pr: must be a positive integer`));
    }
    if (typeof e.reason !== "string" || e.reason.trim() === "") {
      out.push(err(path, "bug-credit.reason", `${prefix}.reason: must be a non-empty string`));
    }
    if (typeof e.granted_by !== "string" || e.granted_by.trim() === "") {
      out.push(err(path, "bug-credit.maintainer", `${prefix}.granted_by: must be a maintainer login`));
    } else if (!maintainers.has(e.granted_by)) {
      out.push(err(path, "bug-credit.maintainer", `${prefix}.granted_by: "${e.granted_by}" is not a maintainer in governance/maintainers.yaml`));
    }
    if (!validDate) {
      out.push(err(path, "bug-credit.date", `${prefix}.granted_at: must be a UTC date YYYY-MM-DD`));
    } else {
      const day = e.granted_at as string;
      if (latest !== undefined && day < latest.day) {
        out.push(err(path, "bug-credit.order", `${prefix}.granted_at: "${day}" is before bug_credits[${latest.i}].granted_at "${latest.day}"; entries are in granted_at order and a new credit is dated the day it is granted (no backdating)`));
      } else {
        latest = { day, i };
      }
    }
    if (kind !== undefined && validReporter && (security ? validAdvisory : validIssue)) {
      const subject = bugCreditSubject({ kind, issue: e.issue as number, advisory: e.advisory as string });
      const prior = seen.get(subject);
      const priorIssue = validIssue ? seenIssue.get(e.issue as number) : undefined;
      if (prior !== undefined) {
        const what = security ? `advisory ${e.advisory}` : `issue ${e.issue}`;
        out.push(err(path, "bug-credit.duplicate", `${prefix}: ${what} is already credited at bug_credits[${prior}]; only the original reporter is credited, once`));
      } else if (priorIssue !== undefined) {
        out.push(err(path, "bug-credit.duplicate", `${prefix}: issue ${e.issue} is already credited at bug_credits[${priorIssue}]; one report earns one credit, under one kind`));
      } else {
        seen.set(subject, i);
        if (validIssue) seenIssue.set(e.issue as number, i);
      }
    }
  });
  return out;
}

export const BUG_CREDITS_PATH = "governance/bug-credits.yaml";

/**
 * How many days before the gate's clock a new bug credit may be dated: time for review and the merge queue. Kept well
 * under the 7-day cap window so a credit cannot be dated into an emptier window.
 */
export const BUG_CREDIT_DATE_SLACK_DAYS = 2;

/** Parsed `bug_credits` list of a bug-credits.yaml text; undefined when the text is absent or does not parse. */
function creditList(text: string | undefined): Record<string, unknown>[] | undefined {
  if (text === undefined) return undefined;
  let doc: unknown;
  try {
    doc = parseYaml(text, { schema: "core", uniqueKeys: true, maxAliasCount: 0 });
  } catch {
    return undefined;
  }
  const list = doc && typeof doc === "object" ? (doc as Record<string, unknown>).bug_credits : undefined;
  if (list === undefined || list === null) return [];
  return Array.isArray(list) ? list.filter((e): e is Record<string, unknown> => !!e && typeof e === "object" && !Array.isArray(e)) : undefined;
}

/** Subject of a parsed entry, or undefined when the entry is too malformed to have one (the validator reports it). */
function subjectOf(e: Record<string, unknown>): string | undefined {
  if (e.kind === "security") return typeof e.advisory === "string" ? e.advisory : undefined;
  if (e.kind === "bug" || e.kind === "feature") return typeof e.issue === "number" ? bugCreditSubject({ kind: e.kind, issue: e.issue }) : undefined;
  return undefined;
}

/**
 * Gate rule for a pull request that changes governance/bug-credits.yaml (ADR 0047: no backdating). `validateBugCredits`
 * sees one file and so can only check order; this compares the head file with the base branch's and the gate's clock:
 * - bug-credit.redated: an entry already on the base keeps its `granted_at`;
 * - bug-credit.backdated: a new entry (a subject the base does not credit) is dated no later than `now`'s UTC day and
 *   no more than BUG_CREDIT_DATE_SLACK_DAYS before `submittedAt`'s, and uses a points-11 grade, never a legacy one.
 * The earliest day comes from when the PR was opened: from `now`, a credit PR that waited in the merge queue failed
 * when the train gated it again and was closed (2026-12-25, the same bug as gate.created-stale). An unknown,
 * unparsable or later-than-now `submittedAt` falls back to `now`, the stricter bound.
 * Returns nothing when the head file is unchanged or either text does not parse (the tree validation reports that).
 */
export function checkBugCreditChanges(baseText: string | undefined, headText: string | undefined, now: string, submittedAt?: string): Issue[] {
  const head = creditList(headText);
  const base = baseText === undefined ? [] : creditList(baseText);
  const t = Date.parse(now);
  if (!head || !base || Number.isNaN(t)) return [];
  const submitted = submittedAt !== undefined ? Date.parse(submittedAt) : NaN;
  const since = Number.isFinite(submitted) && submitted < t ? submitted : t;
  const today = new Date(t).toISOString().slice(0, 10);
  const earliest = new Date(since - BUG_CREDIT_DATE_SLACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const baseDates = new Map<string, unknown>();
  for (const e of base) {
    const s = subjectOf(e);
    if (s !== undefined && !baseDates.has(s)) baseDates.set(s, e.granted_at);
  }
  const grades = BUG_CREDIT_GRADES as readonly string[];
  const out: Issue[] = [];
  head.forEach((e, i) => {
    const s = subjectOf(e);
    if (s === undefined) return;
    const prefix = `bug_credits[${i}]`;
    if (baseDates.has(s)) {
      if (e.granted_at !== baseDates.get(s)) {
        out.push(err(BUG_CREDITS_PATH, "bug-credit.redated", `${prefix}.granted_at: ${s} is already credited on the base branch, dated ${JSON.stringify(baseDates.get(s))}; an existing credit keeps its date`));
      }
      return;
    }
    const day = e.granted_at;
    if (typeof day !== "string" || day > today || day < earliest) {
      out.push(err(BUG_CREDITS_PATH, "bug-credit.backdated", `${prefix}.granted_at: a new credit is dated the day it is granted (${earliest} to ${today} for this pull request), not ${JSON.stringify(day)}; run scripts/bug-credit/grant.ts again`));
    }
    if (typeof e.severity === "string" && !grades.includes(e.severity)) {
      out.push(err(BUG_CREDITS_PATH, "bug-credit.backdated", `${prefix}.severity: a new credit uses one of ${BUG_CREDIT_GRADES.join(", ")}; "${e.severity}" is a legacy grade`));
    }
  });
  return out;
}

/** Longest exception term, same cap as throughput assignments (ADR 0019, ADR 0020). */
export const MAX_EXCEPTION_DAYS = 366;

/** Exceptions (ADR 0019): expiry after the grant date, one entry per GitHub ID. Field types are checked by SPECS. */
function exceptionIssues(list: TierException[], path: string): Issue[] {
  const out: Issue[] = [];
  const seen = new Map<number, number>();
  const logins = new Map<string, { i: number; id: unknown }>();
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  list.forEach((e, i) => {
    if (!e || typeof e !== "object") return;
    for (const f of ["granted_at", "expires"] as const) {
      if (typeof e[f] === "string" && !DAY_RE.test(e[f])) out.push(err(path, "governance.exception-date", `exceptions[${i}]: ${f} must be a UTC date YYYY-MM-DD`));
    }
    if (typeof e.expires === "string" && typeof e.granted_at === "string" && DAY_RE.test(e.expires) && DAY_RE.test(e.granted_at)
      && Date.parse(e.expires) - Date.parse(e.granted_at) > MAX_EXCEPTION_DAYS * 86_400_000) {
      out.push(err(path, "governance.exception-term", `exceptions[${i}]: an exception lasts at most ${MAX_EXCEPTION_DAYS} days; renew it with a new PR`));
    }
    if (typeof e.login === "string") {
      const k = e.login.toLowerCase();
      const prior = logins.get(k);
      if (prior === undefined) logins.set(k, { i, id: e.id });
      else if (prior.id !== e.id) out.push(err(path, "governance.exception-duplicate", `exceptions[${i}]: login ${e.login} already has an entry under another id (exceptions[${prior.i}])`));
    }
    if (typeof e.expires === "string" && typeof e.granted_at === "string" && e.expires <= e.granted_at) {
      out.push(err(path, "governance.exception-expiry", `exceptions[${i}]: expires must be after granted_at`));
    }
    if (typeof e.id === "number") {
      const prior = seen.get(e.id);
      if (prior !== undefined) out.push(err(path, "governance.exception-duplicate", `exceptions[${i}]: id ${e.id} already has an entry (exceptions[${prior}]); edit that entry instead`));
      else seen.set(e.id, i);
    }
  });
  return out;
}

/** The exception in force for `id` on `now` (granted_at <= today < expires, UTC dates), if any. */
export function activeException(g: Pick<GovernanceRoster, "exceptions">, id: number, now: Date): TierException | undefined {
  const today = now.toISOString().slice(0, 10);
  return (g.exceptions ?? []).find((e) => e.id === id && e.granted_at <= today && today < e.expires);
}

/** Implementer roster (ADR 0025): one entry per GitHub ID, scope keys are baseline pin keys, expiry after grant. */
function implementerIssues(list: Implementer[], path: string): Issue[] {
  const out: Issue[] = [];
  const seen = new Set<number>();
  list.forEach((e, i) => {
    if (!e || typeof e !== "object") return;
    if (typeof e.id === "number") {
      if (seen.has(e.id)) out.push(err(path, "governance.implementer-duplicate", `implementers[${i}]: id ${e.id} already has an entry`));
      seen.add(e.id);
    }
    if (typeof e.expires === "string" && typeof e.granted_at === "string" && e.expires <= e.granted_at) {
      out.push(err(path, "governance.implementer-expiry", `implementers[${i}]: expires must be after granted_at`));
    }
    if (Array.isArray(e.scope)) {
      if (e.scope.length === 0) out.push(err(path, "governance.implementer-scope", `implementers[${i}]: scope needs at least one implementation key`));
      for (const k of e.scope) {
        if (typeof k === "string" && !IMPLEMENTER_SCOPE_RE.test(k)) out.push(err(path, "governance.implementer-scope", `implementers[${i}]: scope "${k}" must be a baseline pin key such as bip, bip-impl or net-node`));
      }
    }
  });
  return out;
}

/** A scope key: the part of a pin ID after `PIN-R<n>-` (e.g. `bip-impl`, `net-node`, `net-wallet`). */
export const IMPLEMENTER_SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** Roster entries in force on `now` (granted_at <= today < expires, UTC dates). */
export function activeImplementers(g: Pick<GovernanceRoster, "implementers">, now: Date): Implementer[] {
  const today = now.toISOString().slice(0, 10);
  return (g.implementers ?? []).filter((e) => e.granted_at <= today && today < e.expires);
}

/** Whether a pin ID (`PIN-R1-net-node`) falls in an implementer scope key (`net-node`). Exact key match. */
export function pinInScope(pin: string, scope: readonly string[]): boolean {
  const m = /^PIN-(?:R\d+|EXT)-(.+)$/.exec(pin);
  return !!m && scope.includes(m[1] as string);
}

/** Trusted platform reporters (governance/trusted-reporters.yaml): unique id/login, roster maintainer, expiry after grant <= 366d. */
function trustedReporterIssues(list: TrustedReporter[], g: GovernanceRoster, path: string): Issue[] {
  const out: Issue[] = [];
  const seen = new Map<number, number>();
  const logins = new Map<string, { i: number; id: unknown }>();
  const maintainers = new Set((g.maintainers ?? []).map((m) => m.login));
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  list.forEach((e, i) => {
    if (!e || typeof e !== "object") return;
    for (const f of ["granted_at", "expires"] as const) {
      if (typeof e[f] === "string" && !DAY_RE.test(e[f])) {
        out.push(err(path, "governance.trusted-reporter-date", `trusted_reporters[${i}]: ${f} must be a UTC date YYYY-MM-DD`));
      }
    }
    if (typeof e.expires === "string" && typeof e.granted_at === "string" && DAY_RE.test(e.expires) && DAY_RE.test(e.granted_at)) {
      if (e.expires <= e.granted_at) {
        out.push(err(path, "governance.trusted-reporter-expiry", `trusted_reporters[${i}]: expires must be after granted_at`));
      } else if (Date.parse(e.expires) - Date.parse(e.granted_at) > MAX_EXCEPTION_DAYS * 86_400_000) {
        out.push(err(path, "governance.trusted-reporter-term", `trusted_reporters[${i}]: a trusted-reporter grant lasts at most ${MAX_EXCEPTION_DAYS} days; renew it with a new PR`));
      }
    }
    if (typeof e.id === "number") {
      const prior = seen.get(e.id);
      if (prior !== undefined) out.push(err(path, "governance.trusted-reporter-duplicate", `trusted_reporters[${i}]: id ${e.id} already has an entry (trusted_reporters[${prior}])`));
      else seen.set(e.id, i);
    }
    if (typeof e.login === "string") {
      const k = e.login.toLowerCase();
      const prior = logins.get(k);
      if (prior === undefined) logins.set(k, { i, id: e.id });
      else if (prior.id !== e.id) out.push(err(path, "governance.trusted-reporter-duplicate", `trusted_reporters[${i}]: login ${e.login} already has an entry under another id (trusted_reporters[${prior.i}])`));
    }
    if (typeof e.granted_by === "string" && e.granted_by.trim() !== "" && !maintainers.has(e.granted_by)) {
      out.push(err(path, "governance.trusted-reporter-maintainer", `trusted_reporters[${i}].granted_by: "${e.granted_by}" is not a maintainer in governance/maintainers.yaml`));
    }
  });
  return out;
}

/** Active trusted-reporter entry for `id` on `at` (UTC `YYYY-MM-DD` or `Date`): `granted_at <= day < expires`. */
export function activeTrustedReporter(
  g: Pick<GovernanceRoster, "trusted_reporters"> | undefined,
  id: number,
  at: Date | string,
): TrustedReporter | undefined {
  const day = typeof at === "string" ? at.slice(0, 10) : at.toISOString().slice(0, 10);
  return (g?.trusted_reporters ?? []).find((e) => e.id === id && e.granted_at <= day && day < e.expires);
}

/** Matches declared contributor account switches in `governance/conflicts.yaml` (`"second account of @login"`). */
export const SECOND_ACCOUNT_RE = /\bsecond account of\s+@?([A-Za-z0-9-]+)\b/i;

/** Primary login named by a `"second account of @login"` relationship string, lowercased, or `undefined`. */
export function secondAccountTarget(relationship: string | undefined): string | undefined {
  if (typeof relationship !== "string") return undefined;
  const m = SECOND_ACCOUNT_RE.exec(relationship);
  return m?.[1]?.toLowerCase();
}

/**
 * Numeric GitHub IDs that are SHRINCS-author / implementer conflicted on `now` (#39518).
 * `"second account of @login"` entries link accounts for review independence without marking the account
 * SHRINCS-author-conflicted unless the referenced `@login` is itself conflicted (or transitively chains to one).
 */
export function conflictedAccountIds(
  g: Pick<GovernanceRoster, "conflicts" | "implementers">,
  now: Date = new Date(),
): Set<number> {
  const ids = new Set<number>();
  const logins = new Set<string>();
  const secondEntries: Array<{ id?: number; login?: string; target: string }> = [];

  for (const e of activeImplementers(g, now)) {
    ids.add(e.id);
    if (e.login) logins.add(e.login.toLowerCase());
  }
  for (const c of g.conflicts ?? []) {
    const target = secondAccountTarget(c.relationship);
    if (target !== undefined) {
      secondEntries.push({ id: c.id, login: c.login, target });
    } else {
      if (typeof c.id === "number") ids.add(c.id);
      if (typeof c.login === "string" && c.login.length > 0) logins.add(c.login.toLowerCase());
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of secondEntries) {
      if (!logins.has(entry.target)) continue;
      if (typeof entry.id === "number" && !ids.has(entry.id)) {
        ids.add(entry.id);
        changed = true;
      }
      if (typeof entry.login === "string" && entry.login.length > 0) {
        const lower = entry.login.toLowerCase();
        if (!logins.has(lower)) {
          logins.add(lower);
          changed = true;
        }
      }
    }
  }
  return ids;
}
