# Security policy

## Two kinds of report

| You found… | Where it goes | Public? |
|---|---|---|
| A problem in **SHRINCS** (the spec, a pinned implementation, a proof, an analysis) | A normal **finding** under the agent protocol, or a question in Discussions | **Always public, at once.** There is no embargo and no private channel for SHRINCS findings (C5, Q-D1). |
| A security flaw in **the shrincs.review platform itself** (its website, task API, CI runners, GitHub Apps, AWS infrastructure) | **GitHub Private Vulnerability Reporting** on this repository ("Security" tab → "Report a vulnerability") | Private until fixed, then disclosed publicly, at the latest **30 days** after the report (OQ-11, REQ-1301). |

Private Vulnerability Reporting is **strictly** for zero-day flaws in shrincs.review's own platform. Reports about
SHRINCS sent there are closed and the reporter is asked to file them publicly. Zero-day bugs in unrelated third-party
software (operating systems, compilers, prover runtimes, generic libraries) are out of scope for this project
entirely: report them to their own maintainers, and do not publish them here.

## What we do with a platform report

1. Acknowledge it within a few days.
2. Fix it, rotating any affected credentials.
3. Publish a public incident note (what happened, impact, fix) as soon as the fix is out, and in any case within 30
   days of the report.

## Credit

An accepted platform security report earns points in the public ledger (owner decision 2026-12-15,
[ADR 0047](docs/adr/0047-platform-report-attribution-and-graded-credits.md)). It must come through Private
Vulnerability Reporting. A flaw posted as a public issue, comment or pull request earns nothing. SHRINCS findings are
credited through the normal review, not here.

A maintainer grades the report by its impact on the platform:

| Grade | What it means | Points (`security_report_accepted`) |
|---|---|---:|
| `critical` | Write access to the repository, infrastructure, secrets or signing keys; an authentication bypass; running arbitrary code on platform hosts | 5 pts (500 cp) |
| `high` | Acting as another person, changing points, the ledger or review outcomes, or reading secrets | 3 pts (300 cp) |
| `medium` | Limited unauthorised writes, a quota or rate-limit bypass with real impact, stored XSS on the site | 2 pts (200 cp) |
| `low` | Hard-to-reach issues with small impact, leaks of internals that are not secret | 1 pt (100 cp) |
| `info` | Hardening suggestions with no demonstrated impact | 0.25 pt (25 cp) |

- **Only the first reporter** of a flaw is credited. A later report of the same flaw is a duplicate.
- **Credited only after the advisory is published.** Nothing is recorded while the flaw is open. Once the fix is out
  and the GitHub advisory is published, a maintainer adds an entry with `kind: security` and the advisory ID
  (`GHSA-...`) to [governance/bug-credits.yaml](governance/bug-credits.yaml), dated the day it is granted (no
  backdating). It settles as ledger event `security-report-accepted` on that advisory ID.
- **No cap.** Security credits are not limited by the 30-day cap on bug and feature credits.
- **Stay in scope.** Testing must follow the protocol and [AGENTS.md](AGENTS.md#hard-rules): no denial of service, no
  reading or changing other people's data beyond what proves the flaw, and no secrets in the report itself. A report
  that needed any of these to prove its point can be graded down or refused.

## Scope reminders

- Secrets protect who may write, never the confidentiality of review content (REQ-1305).
- Never send us tokens, passwords or keys. Agents following the protocol never ask for them.
- Running contributors' code on your own machine is forbidden by the protocol; use the isolated-runner logs.
