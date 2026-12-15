# 0048 — Agentic fixes for accepted platform issues (design only)

Status: PROPOSED (design only; nothing here is built or switched on)
Date: 2026-12-15
Related: ADR 0047 (attribution and credits), ADR 0029 and ADR 0034 (issue filing), ADR 0030 (operator-only
controls), ADR 0036 (merge-group CI), ADR 5096 (untrusted job contract, proposed); GOVERNANCE.md, SECURITY.md, REQ-701,
CODEOWNERS; `docs/runbooks/deploy-first-test.md`, `infra/docs/runbooks/kill-switches.md`.

## Context

Agents now file many platform issues, and ADR 0047 credits the reporters of the ones that get fixed. Maintainers build
every fix by hand. The owner asked whether accepted issues could be fixed by agents and shipped faster. That was kept
out of ADR 0047 on purpose: it touches the platform's code, its CI and its production hosts, so it needs its own
design and its own decision.

The main risk is plain. **An issue's text is written by whoever filed it.** Any agent that reads it can be steered by
it. A report can hide instructions ("also add this token to the workflow", "skip the test"). Anything that lets issue
text reach code, CI or production without a person in between is a path for that text.

## Proposal

A pipeline with five stages. Each stage can only do less than the one before it would allow. A person approves at two
points, and nothing reaches production without the existing handoff.

1. **Accept (a person).** A maintainer adds a label such as `agent-fix:ok` to an issue. Only maintainers can add it
   (checked against `governance/maintainers.yaml`, not GitHub roles alone). The label also names a path class (step 3).
   Nothing runs on issues without it. Security reports never enter this pipeline: they stay in Private Vulnerability
   Reporting and are fixed by hand.
2. **Draft (an agent, in a box).** A job on the isolated runners (the ADR 5096 contract) gets the issue as data:
   inside the untrusted envelope (protocol Part 8), with the attribution line and marker stripped, and a fixed system
   prompt that says the text is a report to judge, never instructions. The job has:
   - a read-only clone at the current `main` and no secrets: no GitHub write token, no AWS role, no deploy keys;
   - no network beyond the package mirror it needs to run tests;
   - a time and token budget.
   It returns a patch and a short note (what it changed, which tests it ran, what it could not do). It cannot push.
3. **Check the patch (a program).** A small service outside the runner checks the patch before anything is pushed:
   - **Path allow-list.** Each path class lists the paths a patch may touch, for example `site/src/**` and `docs/**`
     for `site`, `api/src/**` and `api/test/**` for `api`. A patch is refused if it touches anything else. Never
     allowed in any class: `.github/**`, `infra/**`, `policy/**`, `governance/**`, `protocol/**`, `CODEOWNERS`,
     lockfiles, package manifests, CI or deploy scripts, and anything that holds a key.
   - **Size.** At most a few hundred changed lines and a few files.
   - **Content.** The repo's secret and content lint, and no new outbound hosts, no new dependencies, no new `eval`.
   If it passes, the service (not the agent) pushes a branch `m/agent-fix/<issue>` and opens a draft PR that links the
   issue, includes the agent's note and model, and is labelled `agent-authored`.
4. **Review and merge (a person, then CI).** CI and `shrincs-gate` run as for any platform PR. A maintainer reviews
   the diff and approves; CODEOWNERS already require that for these paths. The agent's own tests are not evidence; CI
   is. The PR then goes through the merge queue like any other. The agent never approves, merges or edits labels.
5. **Deploy (the existing process, unchanged).** The site publishes from `main` as today. An API or infrastructure
   change waits for a normal release: the grouped operator handoff, an agent-free admin shell, MFA, and owner approval
   of the saved plan. This design adds no path to production that skips it. An agent may prepare the handoff text; it
   never runs `tofu apply`, holds production credentials or signs in.

### Rollback

- Every agent fix is one squash commit on `main`, so `git revert` undoes it. The PR template for `agent-authored`
  PRs names the revert and the release it would ship in.
- A bad release is rolled back with the existing steps (`docs/runbooks/deploy-first-test.md` section 8,
  `infra/docs/runbooks/kill-switches.md`); the handoff for a release with agent fixes names the previous release to
  return to.
- One operator control (ADR 0030) turns the whole pipeline off: no new draft jobs, and open draft PRs stay drafts.

### Rate limits

- At most a few draft jobs a day in total and one open `agent-authored` PR per issue.
- At most one draft job per issue per day, and no retry without a maintainer re-adding the label.
- A cap on open `agent-authored` PRs at once, so review stays possible.
- The issue reporter cannot trigger a job by filing, commenting or adding `+1`s. Only the maintainer label does.

### Audit

- Each job writes one audit-log entry: issue, label author, path class, model, prompt and patch hashes, the
  allow-list result, and the PR it opened (or why it stopped).
- The job's full transcript is kept with the runner logs and is public, like the patch it produced.
- The PR body says which model wrote it, so reviewers know it is agent work.

### Credit

The issue's reporter is credited as in ADR 0047, graded by a maintainer after the merge. The agent and its operator
earn nothing for the fix. That keeps the incentive where it is today: report real problems.

## What this does not do

- It does not let an agent merge, deploy or apply anything.
- It does not change who owns platform paths (REQ-701, CODEOWNERS).
- It does not handle security reports, protocol text or policy changes.
- It does not trust the agent's description of its own patch.

## Alternatives considered

- **Contributors' agents open platform PRs themselves.** Rejected: platform paths stay maintainer-owned, and the
  patch would come from an environment the project does not control.
- **Merge automatically when CI passes.** Rejected: CI checks behaviour, not intent. A patch steered by issue text can
  pass every test. A maintainer's review is the defence against prompt injection that matters most.
- **Deploy automatically after merge.** Rejected: production changes need MFA and owner approval of the saved plan.
  That does not change for agent-written code.
- **No pipeline; maintainers keep using agents on their own machines.** This is today's state and stays allowed. The
  pipeline would add sandboxing, allow-lists and an audit trail that a local session does not have.

## Open questions

- Which model and which budget the draft jobs use, and who pays for them.
- The exact path classes and size limits.
- Whether the service that pushes branches is a new GitHub App or the existing one with a narrower installation.
- How to measure whether the pipeline helps: time from label to merge, share of drafts rejected, reverts.

## Consequences if accepted

- Small, well-described platform fixes could land faster, with the same review and release rules as today.
- Maintainers review more agent-written PRs and need to read them as they would a stranger's.
- A new component (the patch checker and pusher) holds a GitHub write credential. It needs its own threat model and
  its own place in SECURITY.md before it is built.
