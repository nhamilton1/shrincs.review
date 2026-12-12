# 0027 — Make `ci-merge-group` a required check on Ruleset M

Status: ACCEPTED (owner approval, 2026-12-11). Ruleset M now requires `ci-merge-group`; `require_ci_merge_group = true`
in `infra/envs/prod/launch.tfvars.example`. The variable's default stays `false` (first deploys and staging unchanged).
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
  Several runs from one contributor can be held before their first merge. **Update (2026-12-12):** the
  [repository policy](../../infra/modules/github/README.md#fork-pr-workflows-not-in-this-module) calls for
  approval only for first-time contributors who are new to GitHub. This changes who waits, not the required checks.
- Queue latency grows by the job's run time (about the length of `vitest` plus the site build), within the
  60-minute check timeout.
- The alternative, keeping it informational and alerting on a red `main` push run, finds the break after it lands.

## Consequences
- Accepted by the owner on 2026-12-11; ruleset M requires `ci-merge-group` next to `shrincs-gate`.
- `infra/modules/github/README.md` (required checks) and ADR 5092 carry an "Update" note.
