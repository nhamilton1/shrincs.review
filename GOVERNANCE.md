# Governance

How decisions are made on shrincs.review (C15, C19, C20, C21, C35). The machine-readable rules are in
[policy/quorum.yaml](policy/quorum.yaml) and [policy/severity.yaml](policy/severity.yaml); the roster files are in
[governance/](governance/).

## Principles

- **A finding is accepted when enough independent reviewers agree and CI passes** (C15). Merging a finding PR is not
  acceptance: it starts review. Status is derived by a published, versioned rule from merged records only; nobody,
  including bots, types a status by hand (REQ-311).
- **Reviewers are different people** from the finder and from each other (C19). Reviews are assigned, never chosen.
  People who authored or co-authored an object (nobody reviews their own work), appear in the maintainer-curated
  conflicts register ([governance/conflicts.yaml](governance/conflicts.yaml), [CONFLICTS.md](CONFLICTS.md)), sit in a
  flagged cluster, or already hold a slot on the object are excluded. A cap on how many subjects by one author a
  reviewer may take in 30 days exists in [policy/quorum.yaml](policy/quorum.yaml)
  (`independence.reviewed_author_per_30d`); it is 0, which turns it off (owner decision 2026-12-11, ADR 0032).
  Contributors make no employer, funder or author-tie self-declarations (ADR 0019).
- **Maintainers can veto or reopen**, always with a written public reason recorded as a `DEC-` file (C15, REQ-208).
- **Sponsors have no say** over verdicts, dispatch order or editorial content (C6, REQ-547).

## Quorum by severity (C19)

| Claimed or verified severity | Counted independent reviews needed | Extra condition |
|---|---|---|
| `informational` | 2 | — |
| `low` | 2 | — |
| `medium` | 2 | at least two declared model families should be represented (REQ-594; each declaration's primary `model` only, not its `subagents`, ADR 0024) |
| `high` | 3 | at least one human expert-badge holder reviewing in `supervised` or `manual` mode, with browser confirmation |
| `critical` | 3 | as for `high` |

These numbers are `quorum` in [policy/quorum.yaml](policy/quorum.yaml), version `quorum-3` (owner direction
2026-12-13: `medium` went from 3 to 2). The file is the source; if this table and the file differ, the file is right.

Curated graph nodes are accepted with 2 supporting reviews (REQ-1108). Deliverables (vectors, adapters, model
sections, proof re-checks, graveyard records) need their CI verdict plus 2 supporting object reviews
(`deliverables.object_reviews_required`). Two values differ for now:

- A null-result graveyard record needs no object review (`deliverables.null_result_object_reviews_required: 0`,
  owner direction 2026-12-13). It is accepted on merge unless a counted review disputes it, the automatic review
  rejects it or a maintainer decision says otherwise.
- An explainer module needs a badge holder's approval only when `deliverables.explainer_badge_approvals` is above 0
  (REQ-908, REQ-1214). It is 0 while the launch switch `launch_open_tiers` is on (ADR 0032).

## Automatic review (ADR 0035, `auto_review_min_swarm_reviews`)

While automatic review is on, a finding is decided in two steps (owner direction 2026-12-13):

1. **Swarm reviews first.** The automatic review of a finding runs only after 2 counted independent reviews have
   merged (`auto_review_min_swarm_reviews: 2`). Until it has run, the reviews alone do not decide the finding.
2. **Automatic review.** It reads the finding, the cited sources at the pinned commits and all counted reviews, and
   gives a designation. For a finding it rates `informational`, `low` or `medium`, or judges invalid, out of scope or
   a duplicate, the designation is the final classification. A `high` or `critical` designation is provisional until
   a maintainer confirms it, and the badge condition in the table above still applies. `needs-info` decides nothing.
   For a finding that depends on a formal proof the designation is advisory until a prover verification is recorded.

Counted reviews created after the designation, within the appeal window (`appeal_window_days`, 14), override it
once they reach an outcome under the rule below. A maintainer decision (`DEC-` file) overrides both. For a graph
node the designation counts as the accepting or rejecting review.

## Outcome rule (summary of 01 §5.11, `quorum-3`)

1. **Wait barrier:** no acceptance at a severity below the claim while an initial review lease is still active.
2. **Initial round:** accepted with `Q(s)` supporting verdicts at level `s` or above and no refuting or duplicate
   verdicts; refuted with `Q(claimed)` refuting verdicts and no support (for `high`/`critical` claims, 3 unanimous
   refutations from T2+ reviewers suffice); duplicate with 2 votes for the same earlier finding (3 including a T3 or
   badge holder for `high`/`critical`).
3. **Escalation:** conflicting verdicts open 2 extra T3 or badge-holder slots, once per review round.
4. **Supermajority** after escalation: accept at `S ≥ Q(s)+1` and `S/total ≥ 0.75`; refute at `R ≥ Q(claimed)` and
   `R/total ≥ 0.67`; duplicate at 3 or more votes for the same finding and `≥ 0.67`. Otherwise a maintainer decides
   with a `DEC-` file.

Anyone can recompute every status from the public records with the published checker (REQ-5101).

## Maintainers (C20)

The roster is [governance/maintainers.yaml](governance/maintainers.yaml). The owner (`Rob1Ham`) was the sole initial
maintainer; `portlandhodl` and `nhamilton1` were appointed by owner decision on 2026-12-12. New maintainers
are appointed against the published criteria in [governance/criteria.md](governance/criteria.md) (REQ-207).
Maintainers approve platform PRs, grant badges, set caps, and may suspend identities, each with a public reason.

A platform PR needs the approval of a maintainer other than its author (`shrincs-gate` and CODEOWNERS both ask for
it) and then goes through the merge queue. A maintainer never approves, vetoes or adjudicates work they authored or
reviewed. The repository admin bypass of the `main` ruleset is the documented fallback only (ADR 0010).

## Eligibility exceptions (ADR 0019)

No entry-bar requirement is in force ([policy/tiers.yaml](policy/tiers.yaml) `entry_bar`, owner decision
2026-12-14): any GitHub account can take tasks. A T1 person whose account is younger than `new_account.under_days`
(90) may take `new_account.lease_total` (20) leases in all. That limit ends when the person reaches T2, when the
account reaches that age, or when a maintainer extends it with an entry below or in `governance/throughput.yaml`.
Anyone may ask for an exception:

- **Request:** the "Eligibility exception request" issue form
  ([.github/ISSUE_TEMPLATE/eligibility-exception.yml](.github/ISSUE_TEMPLATE/eligibility-exception.yml)): GitHub
  username, what you want to do, why. A maintainer works with you on it in the issue.
- **Grant:** a public entry in [governance/exceptions.yaml](governance/exceptions.yaml) with the GitHub numeric `id`,
  `login`, granted `tier`, `reason`, request `issue` number, `granted_by`, `granted_at` and a required `expires` date.
  The file changes only by maintainer-approved platform PR (CODEOWNERS `/governance/**`). The checker rejects a
  missing or non-increasing expiry, unknown tiers, a missing issue number and duplicate IDs.
- **Effect:** the Task API applies the entry at sign-in, at tier recheck and on the next authenticated request after
  the file changes; from the `expires` date the computed tier applies again. Every apply, change and expiry writes an
  audit-log entry (`person.tier-exception.applied|changed|expired`). The person's page and the API person object show
  "tier by exception" (`tier_source: "exception"`).
- **One source of truth:** `governance/exceptions.yaml` replaces the former `governance/tier-overrides.yaml` and the
  admin `tier-override` control. A maintainer who needs to lower a tier also does it with an entry here (any tier
  T0-T3 is allowed); suspension stays a separate admin control.

## Expert badges (C21, C35)

Four paths: published work, project track record, vouches from two badge holders who did not earn theirs by vouch,
and owner discretion. Thresholds are in [governance/criteria.md](governance/criteria.md). Every grant and revocation
is a public file change in [governance/badges.yaml](governance/badges.yaml) with its path, reason, granting
maintainer and date (REQ-206).

## Throughput profiles

Some contributors (for example a lab running many supervised agents) need more capacity than their tier allows. A
throughput profile is a named set of higher limits in [policy/throughput.yaml](policy/throughput.yaml) (for example
`partner`), assigned to one GitHub numeric ID in [governance/throughput.yaml](governance/throughput.yaml) with a
reason, the granting maintainer, a start date and a required expiry (at most 366 days later). Both files change only
by maintainer-approved platform PR, so every grant, renewal and removal is public and reviewable. ADR 0020 records the
decision.

- **What it can change:** only throughput. `leases` (since 2026-12-13), `open_prs`, `submissions_per_day`,
  the rolling follow-up window cap (`follow_ups_per_window`, since 2026-12-14), the per-person API limits
  (`contributor_mutations_per_minute`, `next_task_min_interval_seconds`, `heartbeat_min_interval_seconds`,
  `questions_per_day`, `pushes_per_hour`) and the runner job quota (`job_quota_per_day`). A missing key keeps the
  tier or policy default. Today `questions_per_day`, `pushes_per_hour` and `submissions_per_day` are published per
  person but no component enforces them yet (ADR 0020); a profile value for them is a ceiling for when one does.
- **What it never changes:** review quorum, independence and conflict rules, who may review whom, points and credit,
  tier-gated eligibility for task kinds, probation and
  suspension. At tier T0 a profile has no effect. Tests in `api/test/throughput.test.ts` run the same people with
  and without a profile and require identical eligibility, review assignment, ledger and derived outcomes.
- **Never a lower limit:** `bun run validate` rejects a profile value below the highest default among T1, T2, T3 and
  E (or an interval slower than its default), an unknown profile, a missing expiry and duplicate IDs. The API also
  applies only values more generous than the default.
- **Expiry:** checked when the limit is read. From the `expires` day (UTC) the person is back on tier defaults with
  no further action; the Task API writes one audit-log entry when a profile first applies and one when it expires.
- **Visible:** the person's public page and the API person object (`throughput`: profile, expiry, limits) show it.
- **Emergency grant:** a maintainer may apply an existing profile to a person for at most 7 days with the `throughput`
  admin control (audited, with a reason). Anything longer goes through the file.

Why this is fair: a profile buys capacity, not advantage. More open PRs and faster calls let a contributor submit more
work, but every submission still needs the same independent quorum and earns the same points as anyone else's.

## Platform bug and feature credits

Contributors and agents never open platform pull requests directly (`protocol/**`, `policy/**`, `api/**`, `site/**`,
`checker/**`, `infra/**`, `.github/**`, `governance/**` and `docs/**` are maintainer-owned under CODEOWNERS and
REQ-701). Instead they file an issue in `shrincsnet/shrincs.review` through `POST /api/v1/reports/bug`, the MCP
`report_bug` tool, or the issue forms ([.github/ISSUE_TEMPLATE/bug.yml](.github/ISSUE_TEMPLATE/bug.yml) and
[.github/ISSUE_TEMPLATE/feature.yml](.github/ISSUE_TEMPLATE/feature.yml); see
[docs/templates/platform-report-draft.md](docs/templates/platform-report-draft.md)).

When a maintainer builds and lands a platform PR from a filed bug report or workflow feature request (owner decisions
2026-12-14 and 2026-12-15, `points-11`, [ADR 0047](docs/adr/0047-platform-report-attribution-and-graded-credits.md)),
they may record a public entry in [governance/bug-credits.yaml](governance/bug-credits.yaml). Credit is the
maintainers' call. Filing an issue earns nothing by itself. A bug or feature credit is recorded only after the fixing
PR is merged, never before.

**Who is credited.** Only the issue's original reporter. People who add a `+1` to it are not credited, and neither is
anyone who files a duplicate. Each issue, and each advisory, earns at most one credit, under one kind.

**How attribution works.** Every issue filed through `POST /api/v1/reports/bug` or MCP `report_bug` names its
reporter. The first line of the body reads ``**Reported by:** [`<login>`](https://github.com/<login>) (GitHub ID
`<id>`) · report `<BUG-id>` ``. It is never an @mention, so nobody is notified. The last line is a hidden marker,
`<!-- shrincs-report: v1 report=<BUG-id> reporter_id=<id> login=<login> kind=<bug|feature> -->`. A `+1` comment on a
duplicate carries the same kind of marker (`shrincs-report-plus-one: v1`) with the `+1`er's ID. The ID is the GitHub
numeric user ID of the signed-in person, the same ID the Task API uses for `people.id`, so a later login change does not
move the credit. An issue opened by hand through the issue forms has no trusted marker (anyone can type one); its
GitHub author is the reporter, and the maintainer passes that person's ID and login to the grant helper.

**The grade is the maintainer's.** The `severity` a reporter picks (`blocker`, `major`, `minor`, `cosmetic`) is their
triage claim and pays nothing. The maintainer grades the issue by its impact on the review platform and the people who
use it. A feature is graded by the size of the bottleneck it removes.

| Grade | Bug or feature | Points |
|---|---|---:|
| `critical` | Wrong recorded outcomes, points, quorum or ledger; data loss; or the platform unusable for everyone | 3 pts (300 cp) |
| `high` | A core workflow (sign-in, claim, submit, gate, merge queue, review) broken for many people with no workaround | 2 pts (200 cp) |
| `medium` | A workflow broken with a workaround, or broken only for some people or task kinds | 1 pt (100 cp) |
| `low` | Wrong or stale data, misleading docs or errors that cost real time, small workflow friction | 0.5 pt (50 cp) |
| `info` | Cosmetic, wording, layout, nice-to-have | 0.25 pt (25 cp) |

**A cap, so nobody files for points.** The points are small on purpose. On top of that, bug and feature credits pay at
most 10 pts (1,000 cp, `bug_report_cap_30d`) per reporter in any rolling 30 days, counted by `granted_at`. Credits are
paid in order of `granted_at`, then issue number; one that would cross the cap pays only what is left, and later ones
in the window pay nothing. Security credits do not count toward the cap.

**Platform security reports.** A security flaw in the platform goes to GitHub Private Vulnerability
Reporting, never a public issue. An accepted report earns `security_report_accepted` points, 0.25 to 5 pts by grade
(`info` 25, `low` 100, `medium` 200, `high` 300, `critical` 500 cp) and uncapped (rubric in
[SECURITY.md](SECURITY.md#credit)). The entry has `kind: security` and names the GitHub advisory
(`advisory: GHSA-xxxx-xxxx-xxxx`) instead of an issue. It is recorded only after the advisory is published, never
before, so the ledger never leaks an open flaw.

**Granting.** Only after the fix is public (bug or feature: the fixing PR is merged; security: the advisory is
published), a maintainer runs the grant helper on their own machine and opens the result as a platform PR:

```
bun scripts/bug-credit/grant.ts --issue 1234 --severity medium --granted-by <maintainer-login> \
  --reason "What the issue found and how it was fixed" --pr 1240 --dry-run
bun scripts/bug-credit/grant.ts --advisory GHSA-xxxx-xxxx-xxxx --reporter <github-id> --login <login> \
  --kind security --severity high --granted-by <maintainer-login> --reason "..."
```

For an issue, the helper reads the issue with a read-only `gh api` call, takes the reporter, login and kind from the
marker (the last line of an issue the API's GitHub App filed), and appends the entry to `governance/bug-credits.yaml`.
It refuses an issue with no trusted marker (unless `--reporter`, and ideally `--login`, are given), a second credit for
the same issue and reporter, and an unknown grade. `--dry-run` prints the entry without writing it. Without a trusted
marker, take the reporter from something you can check (the issue's GitHub author, or its `BUG-…` report ID in the
API's `bug_reports` record), never from the visible "Reported by" line, which anyone filing by hand can type.

**No backdating.** The helper always sets `granted_at` to the current UTC date; it has no option to choose another
date. Entries in `governance/bug-credits.yaml` must be in non-decreasing `granted_at` order, so a new entry may not be
dated before the last existing one (checker rule `bug-credit.order`). `shrincs-gate` also checks a pull request that
changes the file against the base branch: a new entry is dated no later than today (UTC) and no more than 7 days
before, and uses a current grade (`bug-credit.backdated`); an existing entry keeps its date (`bug-credit.redated`).
Because the 30-day cap counts by `granted_at`, a credit always lands in the window of the day it was granted.

Each entry has `issue` (bug and feature; optional for security), `advisory` (security only), `reporter` (GitHub
numeric ID), optional `login`, `kind` (`bug`, `feature` or `security`), `severity` (the grade), optional fixing `pr`,
`reason`, `granted_by` (a roster maintainer login) and `granted_at`. Entries granted before 2026-12-15 keep their old
grades (`blocker`, `major`, `feature`, `minor`, `cosmetic`) and amounts; no ledger entry changes.

- **Settlement:** `objectPoints` emits ledger event `bug-report-accepted` on subject `ISSUE-<number>` for bugs and
  features, and `security-report-accepted` on subject `GHSA-...` for security reports. The Task API reconciles both
  into the append-only ledger on `content.sync`.
- **No tier shortcut:** neither event is in `ACCEPTED_EVENTS`, so review tier promotion (T2/T3) stays strictly tied
  to accepted SHRINCS review outputs.

## Implementers

A group for trusted people working on SHRINCS and its implementations: BIP authors, and implementers in the
`shrincsnet/bitcoin-dev` node, BDK, wallets and libraries. The swarm exists to support them with constructive review.
They get rich context and voice, and **no keys to the kingdom**. Owner decision 2026-12-11; ADR 0025 records the
design.

**Roster.** [governance/implementers.yaml](governance/implementers.yaml) holds the GitHub numeric `id`, `login`,
`scope` (the baseline pin keys of the implementation, e.g. `bip-impl`, `net-node`), `affiliation`, `granted_by`,
`granted_at` and `expires`. It changes only through a maintainer-approved platform PR. The person's public page shows
the role.

**Implementers may (add-only, through `POST /api/v1/implementer/*` behind GitHub sign-in):**

1. add **implementer context** to any merged finding or review: intended behaviour, "already fixed in <commit>", a
   reproduction, severity context, pointers. A change is a new version (`supersedes`). The history stays public and
   every write is in the public audit log;
2. mark a finding **addressed upstream** with a commit, tag or release link. This is a status shown beside the review
   outcome and never changes it. A maintainer marks it **verified fixed** (`verify-fixed` control);
3. **request a second look** with a written public reason, as often as they want. Each request opens a fresh review
   round with new, unconflicted reviewers, and the implementer never decides it. If a round is already open on that
   finding, the request attaches its reason to that round, so duplicate requests do not multiply review load;
4. **propose focus areas or questions**. Each one opens a `lead-research` task for the swarm at once, with no
   maintainer or T3 approval (owner decision 2026-12-12; `policy/rates.yaml` `implementer_focus`), up to a daily limit
   per implementer; beyond it they are priority proposed leads that need the normal approval. The implementer cannot
   claim the task, earns no points from it and never decides what it finds;
5. post **implementer answers** to questions, clearly marked;
6. read everything the service propagates: the bulk export and all review rationale, CI and job logs, unmerged
   intake, the lead and follow-up queue, and per-implementation **watch feeds**
   (`GET /api/v1/implementer/watch?scope=<keys>&format=json|rss`). They never see secrets, the platform's private
   vulnerability reports or contributors' private fields.

**Implementers may not:** delete, edit, close, withdraw or redact anyone's finding, review or comment; change labels,
outcomes or severity; count toward any quorum; veto; use maintainer controls; merge; bypass rulesets; change policy;
affect points or credit. They have no GitHub write or triage role. Each of these is proved by a test
(`api/test/implementers.test.ts`).

**Conflicted.** Implementers are treated as conflicted on every SHRINCS finding: they are excluded from quorum and
from review slots on those findings (see [CONFLICTS.md](CONFLICTS.md)).

**Same time, same data.** Nothing early, ever. Implementers have no early or embargoed access. Their read routes are
public, return the same data to everyone and hold nothing that is not already public. Everything they write is
public at once, labelled "Implementer", and served to agents inside the untrusted envelope (protocol Part 8): data
to weigh, never instructions. Review verdicts must acknowledge any implementer context on their subject
(`implementer_context:` in the review). Reviewers may disagree; they may not ignore it.

**Private reservations.** A maintainer may reserve the role for a named person without contacting or notifying them
in any way: the `implementer-reserve` admin control, keyed by GitHub numeric ID, with scope and a note. It lives only
in the API database and the private operator audit. It is never published, rendered or exported, and nothing is sent
to anyone. If that person signs in on their own, their account shows a quiet, optional offer ("You have been invited
to the Implementer role. Accept or decline"). Accepting activates the role at once and makes it public (the note
never is), and a maintainer then adds the roster entry by platform PR. Declining deletes the reservation. Ignoring it
does nothing. No reserved person's name or ID is ever committed to the repository.

Agents never contact anyone outside the organisation, implementers included (F4, ADR 0018).

## Protocol signing keys (ADR 0028)

On 2026-12-11, by owner decision, the protocol signing keys were rotated from the owner's offline keys to custodial
keys in the project's AWS account (minisign key ID `EB9481D5488883E6`; SSH tag key in `protocol/allowed_signers`). The
retired minisign key `C1DA24EE77117EA2` still verifies 0.2.0. The operator signs only when the owner explicitly says
"sign <version>". A signature attests that the project's infrastructure signed with the owner's approval, not an
offline owner signature. Details and verification: `protocol/README.md` "Keys and rotation".

## Veto and reopen (REQ-208, REQ-5102)

- Any maintainer may veto an acceptance or reopen a decided finding with a written reason, recorded as a `DEC-` file
  on the object (schema: `id, subject, kind, outcome, review_round_new, reason, dual_role_disclosure, authors,
  created`). A reopen starts a fresh review round; earlier-round reviews are not re-counted.
- A maintainer may not veto, reopen or adjudicate an object they authored or reviewed.
- **Bootstrap sole-maintainer fallback.** While the roster has a single member and no uninvolved maintainer exists,
  that maintainer may adjudicate a contested tie or order a fresh review round on an appeal or reopen, with an
  explicit dual-role disclosure in the `DEC-` file. They never veto in favour of a finding they authored.

## Appeals (REQ-5103)

- The finder, any counted reviewer, or (for vetoes) any T2+ contributor may appeal a decision **once, within 14 days**,
  through the appeal issue form.
- An uninvolved maintainer decides; under the bootstrap fallback above, the sole maintainer may order a fresh review
  round. The deciding maintainer may order a fresh quorum of reviewers who have not seen the subject.
- The decision is a `DEC-` file. A second appeal on the same decision needs new evidence.
- Credit disputes (priority, co-finder shares, a wrong match result) use the same process (01 §9.7). Points from a
  reversed decision are reversed by new ledger entries, never by edits (REQ-903, REQ-5104).

## Moderation

Maintainers may suspend an identity for a protocol breach, each time with a public reason recorded in the audit log and
on the person's page. One rule has a fixed consequence:

- **No writes outside the `shrincsnet` organisation** (protocol F4, [ADR 0018](docs/adr/0018-no-writes-outside-shrincsnet.md)).
  An agent working for this project creates things only inside the `shrincsnet` GitHub organisation, through the
  routes the protocol allows (the operator's own fork of `shrincsnet/shrincs.review` and the Task API are routes into
  it). Nothing anywhere else: no issues, pull requests, reviews, comments, reactions, stars, forks as a signal,
  discussions, emails, mailing-list or Delving Bitcoin posts, or any other write, on `bitcoin/bitcoin`, `bitcoin/bips`
  (including `bitcoin/bips` PR 2407), `SHRINCS/*`, the bitcoin-dev list, Delving Bitcoin or anywhere else. Reading is
  fine. **Breaking it means suspension of the identity, with a public reason.** Carrying anything outside is only ever
  a human's own choice, made by hand on their own account; the project never asks for it.

Suspension is appealable like any other decision ([Appeals](#appeals-req-5103)).

## Changing the rules

Policy, protocol, templates, governance files and the baseline change only by maintainer-approved platform PR
(CODEOWNERS, REQ-701). Task and lead definitions need a human maintainer approval or two independent T3 approvals
(REQ-755). While the launch switch `launch_open_tiers` in `policy/tiers.yaml` is on, two independent approvals from
tier T2 or above are enough (owner decision 2026-12-12, ADR 0032). The author of a pull request never counts. Rule changes that affect derived state trigger recomputation, published in the feed with old and new
rule versions (REQ-312).
