# 0027 — Make `ci-merge-group` a required check on Ruleset M

Status: ACCEPTED (owner approval, 2026-12-11); mechanism superseded by ADR 0036. The decision that a merge group must
pass `ci-merge-group` stands. The ruleset check described below is replaced: `require_ci_merge_group = false` in
`infra/envs/prod/launch.tfvars.example`, and hygiene enforces the job through `shrincs-gate`.
Date: 2026-12-11
Spec references: 03 §2.3 D (Ruleset M), §2.3 E; 01 §5.9 table (`ci-merge-group` "Yes (on merge_group)"), OQ-09;
ADR 5092 (which made it informational).

## Context
- On 2026-12-11 `main` went red: contributor PR #236 (`62827ba`) added `graph/spec/SPC-docs-state-md.md`, citing a
  `PIN-R0-bip` blob the pin recorded as `unverified`. `bun run validate` only flags that (`pin.blob-unverified`), but
  `scripts/test/seed.test.ts` failed on it. The merge queue ran `ci-merge-group` (which runs the unit tests) and it
  failed, but under ADR 5092 the job is informational, so the batch landed anyway.
- Session 12 fixed the data and the test (R0 blobs filled from the audit; the test follows the validator). Nothing
  stops the next disagreement from landing the same way.

## Decision
- Add `ci-merge-group` as a second required check on `M-main`, next to `shrincs-gate`, with `integration_id` = GitHub
  Actions (`ci_merge_group_integration_id`, default 15368, **UNVERIFIED**; set `null` to accept any source).
- Implemented in `infra/modules/github` as a `dynamic "required_check"` behind `require_ci_merge_group` (default
  `false`, ADR 5092 behaviour), passed through `infra/envs/prod`. To switch on, in the enable_github session's
  tfvars:

  ```
  require_ci_merge_group = true
  ```

  then `tofu plan` (expect an in-place change of `module.github[0].github_repository_ruleset.main`, one extra
  `required_check`) and apply with the offline admin App as usual.
- Static test: `infra/tests/policy/merge-group-check.test.ts`.

## Trade-offs
- **A red `main` stalls the queue.** If `main` itself fails `bun run test` (a flaky test, a date-dependent test, or a
  bad admin-bypass merge), every queued batch fails too, and nothing lands until a fix lands. That fix must also pass
  the queue, or go in by the admin bypass (ADR 0010), which skips checks and is audited afterwards.
- **The OQ-09 deadlock comes back for fork PRs awaiting workflow approval.** A ruleset required check also applies to
  the PR. On a PR the job is skipped (`if: merge_group`), and GitHub counts a skipped job as passing. But a fork PR
  whose run waits for approval reports no check at all and cannot be enqueued until a maintainer approves the run.
  With the repository set to require approval only for first-time contributors, that is once per new contributor.
- Queue latency grows by the job's run time (about the length of `vitest` plus the site build), within the
  60-minute check timeout.
- The alternative, keeping it informational and alerting on a red `main` push run, finds the break after it lands.

## Consequences
- Accepted by the owner on 2026-12-11; ruleset M requires `ci-merge-group` next to `shrincs-gate`.
- `infra/modules/github/README.md` (required checks) and ADR 5092 carry an "Update" note.

## Update (ADR 0036, 2026-12-11)
- The intent stays: a merge group that fails `ci-merge-group` must not land.
- The mechanism changes. Ruleset M requires only `shrincs-gate` again, and hygiene completes that check on a merge
  group only after `ci-merge-group` succeeded there (ADR 0036). The `dynamic "required_check"` block stays in the
  module as a switch that is off.
- The estimate above, "once per new contributor", was wrong. The live fork-PR approval policy is
  `all_external_contributors`, so every fork PR's run waited for approval and gate-green record PRs stayed blocked
  (#348).
- 15368 is no longer UNVERIFIED: it is the integration ID on the live ruleset and the `app.id` of the job's check runs.
