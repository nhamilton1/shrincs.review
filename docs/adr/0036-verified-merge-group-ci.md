# 0036 — Verify merge-group CI in `shrincs-gate`

Status: PROPOSED (off by default). Date: 2026-12-12. Related: ADR 0027, ADR 5092, #348.

## Why

Ruleset M applies its required checks to both PRs and merge groups. A fork workflow awaiting approval
never reports even a skipped `ci-merge-group` job, so an otherwise eligible PR can't enter the queue.
Making CI informational again would let a failed batch land, as in #236.

## Decision: dual-enforcement canary only

This change **does not remove the fork approval requirement**. Every deployment, including staging,
requires GitHub Actions' `ci-merge-group` (15368) in the live `main` rules alongside `shrincs-gate`.
The bot checks that native rule before passing a group even with `verify_merge_group_ci = false`.
Production pins it on, including for targeted GitHub applies.
Removing that context requires a separate reviewed change after the canary.

GitHub enforces the [fork workflow approval policy](../../infra/modules/github/README.md#fork-pr-workflows-not-in-this-module)
independently of the canary. The bot neither approves runs nor executes fork code. With `verify_merge_group_ci = true`,
the App's required check has two paths:

- On PRs and reviews, evaluate the usual gate without consulting Actions. Skip only check publication
  on live main queue tips. Labels, closure and intake still apply. Loss of eligibility records a
  durable revoked marker before publishing a separate failed check, even after success. The marker
  blocks concurrent writers and reruns for seven days. If approval or lease data is unavailable
  during PR reevaluation, this can force removal and requeue with a fresh synthetic SHA after
  recovery. This path cannot publish group success. The open-PR cap remains admission-only.
- On `merge_group.checks_requested`, open an in-progress check once the run is visible. Bind the queue
  branch, parent, PR and current head using the live GitHub ref and GraphQL `mergeQueueEntry`. Require
  SQUASH and ALLGREEN: each entry adds one commit and GitHub requires each predecessor to pass separately.
  Don't infer membership from commit messages. Recheck membership before publishing.
- Evaluate hygiene again on the queued PR. A blank PR body holds the group too. A lease API outage
  during queue verification leaves the group pending for retry. A failure blocks immediately. Verify the latest
  `merge_group` run of `.github/workflows/ci.yml` for that SHA and branch via the Actions API. Require
  the expected repository, workflow ID and reviewed workflow blob, a successful run and exactly one
  successful `ci-merge-group` job in its current attempt. Requiring the whole workflow also makes
  `infra` binding. Match jobs to the run ID, attempt, SHA and branch. Re-read the latest run before
  passing: its ID, run number and attempt must still match the App check.
- `workflow_run.in_progress` and `workflow_run.completed` can recover a missing request after the
  same live membership checks. A matching workflow wake records its attempt before loading trusted
  policy or consulting GitHub. The request itself picks up an early completion. Ignore older attempts;
  a rerun keeps its ID and number but gets a new attempt and a separate pending check. Complete
  only pending checks for the latest matching attempt. Never trust a webhook conclusion.
- Conditional S3 writes under `queue-ci/<group SHA>.json` in the existing checkpoint bucket record the
  highest observed run and attempt. A 90-second writer reservation serializes duplicate deliveries;
  a newer attempt supersedes it. Record newer evidence seen during verification too. Check ownership
  again before publishing; retry writes only via fresh reconciliation. Records expire after 7 days.

GitHub reads and check publication aren't atomic. The App also corrects visible prior successes
on the revoked entry, even on retries after publishing the separate failure. GitHub's selection
among duplicate checks matters while updates are in flight or earlier successes are invisible.
The ownership recheck runs even on a lost PATCH response, but an
interrupted invocation can prevent correction. A rerun can start after the last read and leave
the previous success visible until a later event reaches the verifier. Don't rerun a green group
to stop a merge; remove the entry instead.

## Lost deliveries

If failure publication fails, the revoked marker persists. PR or review reevaluation (even after
eligibility returns), a live group request or a workflow wake retries publication. Outstanding
corrections persist by check ID until acknowledged; retries verify ownership again. Duplicate
failed checks are possible. Asynchronous retries are finite; there is no sweeper.

Missing or ambiguous evidence never passes. An unseen run on request or pending evidence at
completion triggers asynchronous retries. Redeliver only a failed ingest. Ingest deduplicates
accepted bodies; redelivery cannot replay a downstream hygiene failure.
If a partial rerun omits the required job, **rerun all jobs**. If retries are exhausted, remove and
requeue the PR or let a blocked group time out (60 minutes).

## Rollout and validation checklist

Keep **`require_ci_merge_group = true`**. Validate the following in a controlled test environment
**before enabling verification in production**. The repository, workflow and App IDs below are
production pins. A separate staging repository needs its own reviewed pins in a test-only build.
Never point a second check writer at the live queue.

- [ ] Before deploying, check the scoped token sees the native rule and confirm the bot (6153614),
      repository (1490990366), workflow (448495780) and Actions (15368) IDs. Confirm the installed
      App has `actions:read` and `merge_queues:read` and receives `merge_group` and `workflow_run`.
      Build and deploy `webhook-ingest`, hygiene and the token broker with `verify_merge_group_ci = true`.
      Verify the deployed versions, hygiene's prefix-only checkpoint read/write permission, and
      that only the hygiene token gains Actions and merge-queue read access. Verify the full
      `liveQueueHead` query with this scoped token.
- [ ] With both checks required, compare PR, group SHA, run ID and attempt against Actions for
      consecutive entries. Confirm pending CI waits, failed CI blocks and successful CI passes.
- [ ] Verify a rerun gets a fresh check, stale completions cannot pass it and removed entries stay
      inactive. Check webhook delivery, retries, API usage and timeouts. Resolve discrepancies first.
- [ ] Verify the **App's** result, not just the merge outcome, on failure, withdrawal of a required
      approval, lease loss and a rerun. Confirm GitHub selects the newer failure over an earlier
      success and that revocation takes effect before GitHub authorizes the merge. Check that
      changing a predecessor's eligibility blocks the batch. A silent lease expiry has no webhook:
      the App verifies at evaluation time and cannot guarantee continuous eligibility until merge.

## Conditions for a future cutover

Resolve the eligibility and timing limitations above. Require a separate reviewed change that
binds removal to the owner-accepted canary SHA-256 matching both `hygiene.zip` and the already
deployed, verifier-enabled Lambda. Recheck at apply time, not just in a saved plan. Drain old
groups and confirm there are no legacy hygiene-only successes still in use. Only then may the
owner consider an App-only ruleset in a separate GitHub admin session. Confirm an eligible fork
enters without approving its PR workflow and waits for real group CI.

## Rollback

Restore `require_ci_merge_group = true` and confirm native enforcement in the live ruleset **before**
disabling verification or reverting bundles. An older hygiene bundle can pass groups on hygiene alone;
the new bundle checks the live native rule when verification is off. Restore native enforcement before
workflow changes too. Disable verification and confirm deployment before landing a new workflow and
matching reviewed pin in `merge-group-ci.ts`; redeploy the matching verifier and repeat validation.
Recheck IDs after a repository transfer, App replacement or workflow recreation.
