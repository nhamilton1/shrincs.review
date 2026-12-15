# 0047 — Platform reports: reporter attribution, graded credits, a cap and a security bonus

Status: ACCEPTED, pending maintainer sign-off (owner request 2026-12-15). Choices marked **[design choice]** were made by
the implementing agent and can be revised without reopening the decision.
Date: 2026-12-15
Amends: the `points-7` credit for platform reports (GOVERNANCE.md "Platform bug and feature credits"), ADR 0029 and
ADR 0034 (the body of issues filed through `report_bug`). Related: SECURITY.md.

## Context

Since 2026-12-14 a maintainer can credit the reporter of a platform bug or feature request once a fix lands
(`governance/bug-credits.yaml`, ledger event `bug-report-accepted`). Three things were missing:

- **Who filed it.** Issues filed through `POST /api/v1/reports/bug` and MCP `report_bug` are opened by the platform's
  GitHub App, so GitHub shows the App as the author. The reporter's login appeared only in the server-added details,
  in no fixed form. To credit someone, a maintainer had to read the issue and look the person up by hand.
- **A grade.** The amounts reused the reporter's own severity words (`blocker` 5 pts down to `cosmetic` 0.5 pt). The
  reporter picks those, so the largest amount went to whoever claimed the most.
- **Security.** A platform security flaw goes to Private Vulnerability Reporting (SECURITY.md) and had no credit at
  all, though it is worth far more to the project than a broken page.

The owner (Rob1Ham) asked on 2026-12-15 to tie API-filed issues to the reporter's GitHub account; to let reporters get
credit for fixes when the maintainers agree, graded `info`, `low`, `medium`, `high` or `critical` with a rubric; to keep
the points small so nobody files issues to farm points; and to give real bonus points for platform security
vulnerabilities.

## Decision

1. **Attribution in every filed issue.** An issue filed with a bearer token starts with one line:
   ``**Reported by:** [`<login>`](https://github.com/<login>) (GitHub ID `<id>`) · report `<BUG-id>` ``. It is never an
   @mention, so nobody is notified (protocol F5 spirit). A login that is not a valid GitHub login is shown as `` `u<id>` ``
   with no link **[design choice]**. The body ends with a hidden marker,
   `<!-- shrincs-report: v1 report=<BUG-id> reporter_id=<id> login=<login> kind=<bug|feature> -->`. A `+1` comment on a
   duplicate carries the `+1`er's ID and a `shrincs-report-plus-one: v1` marker. The unauthenticated preview is
   unchanged. `<id>` is the GitHub numeric user ID, the same value as the Task API's `people.id` and the ledger's
   person, so a login change does not break the link.
2. **The grade is the maintainer's.** The reporter-facing `severity` (`blocker`, `major`, `minor`, `cosmetic`) stays
   as it is, so no client breaks. It is the reporter's triage claim. A credit entry's `severity` is the maintainer's
   grade, by impact on the review platform and its contributors:

   | Grade | Bug or feature (a feature by the size of the bottleneck it removes) | cp |
   |---|---|---:|
   | `critical` | Wrong recorded outcomes, points, quorum or ledger; data loss; the platform unusable for everyone | 300 |
   | `high` | A core workflow (sign-in, claim, submit, gate, merge queue, review) broken for many people, no workaround | 200 |
   | `medium` | A workflow broken with a workaround, or broken only for some people or task kinds | 100 |
   | `low` | Wrong or stale data, misleading docs or errors that cost real time, small workflow friction | 50 |
   | `info` | Cosmetic, wording, layout, nice-to-have | 25 |

3. **A cap.** Bug and feature credits pay at most `bug_report_cap_7d` (1,000 cp, 10 pts) per reporter in any rolling
   7-day window (owner decision 2026-12-15), counted by `granted_at`, both ends included. Entries are paid in order of (`granted_at`, issue); each
   pays the smaller of its grade's amount and what is left. The result does not depend on file order.
4. **Only the original reporter** (owner decision 2026-12-15: no co-reporters). One credit per issue and one per
   advisory, whoever the reporter, and an issue
   credited as a bug or feature is not credited again as security (or the other way round). People who `+1` an issue,
   and people who file a duplicate, are not credited. The validator enforces the one-credit rule
   (`bug-credit.duplicate`); who the original reporter is stays the maintainer's call.
5. **A security bonus.** A new entry kind, `security`, credits an accepted Private Vulnerability Report. It names the
   advisory (`advisory: GHSA-xxxx-xxxx-xxxx`); `issue` is optional, since there may be no public issue. It pays
   `security_report_accepted` (`info` 25, `low` 100, `medium` 200, `high` 300, `critical` 500 cp, i.e. 0.25 to 5 pts;
   maintainer decision 2026-12-15, Rob1Ham, lowering the first draft's amounts) as the new ledger event
   `security-report-accepted` on subject `GHSA-...`. It is not capped and does not count toward the cap. The rubric is
   in SECURITY.md.
6. **Credit only after the fix is public** (maintainer decision 2026-12-15). A bug or feature credit is recorded only
   after the fixing PR is merged. A security credit is recorded only after the GitHub advisory is published, so the
   public ledger never points at an open flaw.
7. **No backdating** (maintainer decision 2026-12-15). The grant helper always sets `granted_at` to the current UTC
   date and has no option to choose another. Entries in `governance/bug-credits.yaml` must be in non-decreasing
   `granted_at` order; the validator rejects a new entry dated before the last existing one (rule `bug-credit.order`).
   The order rule alone cannot see the calendar, so `shrincs-gate` also compares a changed file with the base branch:
   a new entry must be dated between 2 days before the gate's clock and its UTC day, and use a points-11 grade
   (`bug-credit.backdated`); an entry already on the base keeps its `granted_at` (`bug-credit.redated`). Since the
   7-day cap counts by `granted_at`, a credit cannot be moved into an older, emptier window; the 2-day allowance is
   for review and merge-queue time and is kept well under the window.
8. **No tier shortcut.** Neither event is in `ACCEPTED_EVENTS`. Tier promotion stays tied to accepted SHRINCS review
   outputs.
9. **A grant helper.** `bun scripts/bug-credit/grant.ts` reads the issue with a read-only `gh api` call, parses the
   marker, and appends an entry to `governance/bug-credits.yaml` as text, keeping its header comments. It refuses a
   missing marker (unless `--reporter` is given; `--login` recommended), a repeated (issue, reporter) pair and an unknown
   grade, and checks the result with the validator. The maintainer still opens the change as a normal platform PR.
10. **Old entries stand.** `policy/points.yaml` becomes `points-11`. The old grade words stay valid for entries granted
   before 2026-12-15, at their old amounts. The one existing entry (issue 24522, `feature`, 200 cp) keeps its grade and
   amount; no ledger entry changes.

## Alternatives considered

- **Pay the reporter's own severity.** Simple, but it pays the claim, not the impact. Rejected.
- **Pay on filing, or on triage.** Rewards volume, which is exactly the botting the owner wants to avoid. Credit stays
  tied to a maintainer's fix and decision.
- **Credit `+1`ers too, or split the credit.** A `+1` is cheap to post and the API already allows 25 a day. Splitting
  would reward piling on. Rejected; the `+1` marker still records who hit the problem, which helps triage.
- **Rely on GitHub's author field.** The App is the author of API-filed issues. Parsing free text for a login would be
  fragile and could be spoofed by text in the report. The server writes the marker as the last line, after every
  reporter field. **[design choice]** The grant helper trusts only the last non-empty line, and only on an issue the
  App opened; on an issue a person opened by hand, anyone could have typed a marker, so the maintainer names the
  reporter instead.
- **@mention the reporter.** Mentions notify people and can reach accounts outside the organisation. A plain link to
  the profile is enough.
- **A per-issue cap only, or a daily cap.** A rolling 7-day cap in points is easy to read, bounds what a reporter can
  earn from many small issues, and still lets one serious report pay in full.
- **Fold security into `bug-report-accepted`.** Security reports would then share the cap and the small amounts.
  A separate event keeps them visible in the ledger and lets them pay more.
- **Larger bug amounts.** Rejected by the owner: points should not be worth farming.

## Consequences

- Maintainers can credit a reporter in one command, and anyone can check the entry against the issue.
- The issue body now holds the reporter's GitHub login and ID in public. Both are already public on GitHub, and the
  login was already in the server-added details of authenticated reports.
- A reporter who files many small, real problems is paid for the first 10 pts in any 7-day window and not after. The
  issues are still welcome and still fixed.
- The marker is in the issue body, which a maintainer with write access could edit. The grant PR is reviewed like any
  platform PR, and the issue's edit history is public.
- Security grades rest on the maintainer's judgement. A disputed grade uses the normal dispute process
  (GOVERNANCE.md).
- The signed protocol text is not changed. Agents learn of the grades from AGENTS.md 1.5, GOVERNANCE.md and
  SECURITY.md. The protocol can name them in its next version.
