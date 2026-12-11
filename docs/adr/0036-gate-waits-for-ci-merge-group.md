# 0036 — `shrincs-gate` waits for `ci-merge-group` on the merge group; Ruleset M requires only `shrincs-gate`

Status: PROPOSED
Date: 2026-12-11
Spec references: 03 §2.3 D (Ruleset M), §2.3 E; 01 §5.9 table, OQ-09, REQ-751; ADR 0027, 5092, 5090, 5034

## Context
- #236 broke `main`: the merge group's `ci-merge-group` job failed, but the job was informational, so the batch
  landed. ADR 0027 answered by making the job a required check on Ruleset M.
- GitHub applies a ruleset required check to PR heads as well as to merge groups. A fork PR's `ci` run waits for a
  maintainer's approval, because the fork-PR approval policy is `all_external_contributors`. Until then the check
  does not report, and the PR cannot be enqueued.
- So record PRs whose `shrincs-gate` is green stay blocked (#348, #10 item 4).
- Runs on a merge group need no approval: the queue branch belongs to this repository.

## Options considered
- **Approve fork runs from the bot.** Needs Actions write on the bot.
- **A second App check** that mirrors the job. One more required check to keep in step with the gate.
- **Relax the approval policy.** Fork PRs would then run hosted CI without a maintainer's approval.
- **`pull_request_target`.** Runs base-branch code with the base repository's token on fork input, and REQ-1310
  bans it. GitHub also blocks it by default in public repositories since 2026-12-02, unless an Actions event policy
  allows it (GitHub changelog, "pull_request_target enforcement begins December 2").
- **Read the workflow run through the Actions API** (`actions: read` on the hygiene token). Rejected: a wider token,
  and if the installation never granted that permission the token request fails as a whole and every PR gate stops.
- **Post one final gate, with no open run before it.** Rejected: it relies on the group commit carrying no earlier
  gate run, and it evaluates every PR twice.

## Decision
1. **Ruleset M requires only `shrincs-gate`** (`require_ci_merge_group = false`). The ADR 0027 block stays in
   `infra/modules/github` as a switch that is off.
2. **On `merge_group.checks_requested`** hygiene evaluates the group's PRs as before.
   - A failing PR completes `shrincs-gate` as failure at once. So does a group in which no PR is found.
   - Otherwise hygiene opens `shrincs-gate` as `in_progress` on the group commit, with the external ID
     `merge-group:<queue branch>`, and then reads the CI verdict once. That read covers a job that finished first.
3. **The verdict** is the newest `ci-merge-group` check run from `github-actions`, inside a `github-actions` check
   suite whose `head_branch` is the group's queue branch. Only `success` passes. Every other conclusion fails,
   `skipped` included. A queue-branch suite that completed without the job fails too (a run cancelled before its jobs
   started). Anything else is pending.
   - The suite binding matters. After the merge the same commit is the tip of `main`, and the push run adds a
     skipped job of the same name. A commit pushed to a fork has a suite with no `head_branch`.
4. **Two events settle the open run:** `check_run.completed` for `ci-merge-group` from `github-actions`, and
   `workflow_run.completed` for a `merge_group` run. Each makes hygiene read the state again from GitHub and
   complete the run it opened. The event's own conclusion is not trusted. No run is created here, and a completed
   run is never touched.
5. **Two guards.**
   - Every `merge_group` action other than `checks_requested` is ignored. Before, `destroyed` posted a completed
     gate too.
   - The PR and review paths post nothing when the PR's head is the tip of a `gh-readonly-queue/` branch. Otherwise
     a PR pointing at a group commit could put its own gate result on that commit.
6. **No new token scope.** Check runs and check suites are read with the `checks` permission hygiene already has,
   and the queue refs with `contents: read`. Webhook-ingest, merge-queue, the broker and the App manifest do not
   change.
7. **Check-run text** on a merge group holds PR numbers, the queue branch and fixed words only (REQ-577).

## Consequences
- Hygiene is the single enforcer of both the PR rules and the CI result on a merge group.
- It fails closed. Without a successful `ci-merge-group` the gate stays open, and the queue drops the group at the
  60-minute timeout. A lost event costs one such timeout and a re-enqueue. There is no scheduled sweep yet.
- The job name `ci-merge-group`, its `if`, and the app slugs `github-actions` and `shrincs-review-bot` are now part of
  the merge decision. A rename stops the gate from completing. `infra/tests/policy/merge-group-check.test.ts` pins
  the job name.
- A group whose own diff changes `ci.yml` can weaken the job. That is the same trust as the ruleset check had, and
  only an admin can queue a platform change.
- The fork-PR approval setting no longer blocks merges. It only decides whether a fork PR shows `check`.
- **Rollout order: the hygiene Lambda first, the ruleset second. Never the reverse.** The old Lambda posts success on
  a merge group at once, so with a relaxed ruleset CI would bind nothing. To roll back, restore the ruleset check
  first and the Lambda second.
- UNVERIFIED until the first merge group after the deploy:
  - that GitHub delivers `check_run.completed` (from `github-actions`) or `workflow_run.completed` for `merge_group`
    runs to the bot. If neither arrives, every group waits out the timeout;
  - that the merge queue treats the App's `in_progress` check as pending and does not drop the group early;
  - that `git/matching-refs` and `commits/{sha}/check-suites` answer an installation token as they answer a user
    token. If the first fails, every PR event throws and no gate is posted.
