# 5092 — Ruleset M, merge queue and squash message: what is required, and how the trailers reach `main`

Status: PROPOSED
Date: 2026-12-10
Spec references: 03 §2.3 D (Ruleset M, DCO row), §2.3 E; 01 REQ-541, REQ-751, §5.9 table (`ci-merge-group` "Yes (on
merge_group)"), OQ-09; ADR 1005, 5034, 5052

## Context
- 03 §2.3 D pins `ci-merge-group` to GitHub Actions, and the 01 §5.9 table marks it binding on `merge_group`. But a
  ruleset required check applies to the PR **and** to the merge group. On a PR the job is skipped, and GitHub
  counts a skipped job as passing. A fork PR whose workflow run is waiting for approval reports no check at all,
  though, so it can never be enqueued. That is the deadlock OQ-09 settled against.
- REQ-541 needs the trailers to survive the squash. GitHub's squash presets: "Default message", "Pull request
  title", "Pull request title and commit details" (API `PR_TITLE` + `COMMIT_MESSAGES`), and "Pull request title
  and description" (`PR_BODY`). With `PR_BODY` the body would be the PR form, so the trailers would be lost.
- REQ-751 says "up to 50 PRs or every 15 minutes, whichever first" (PROPOSED).

## Decision
- **Required checks on M:** only `shrincs-gate`, with `integration_id` = the bot App. No `ci.yml` job is
  required. `ci-merge-group` runs on every merge group as information. `check` (the full suite with e2e) no
  longer runs on `merge_group`, which keeps queued batches fast. It still runs on PRs and on push to `main`.
- **M also sets** `allowed_merge_methods = ["squash"]` in the PR rule (provider 6.13.0 supports it). The repo-level
  "Allow squash merging only" and squash preset **"Pull request title and commit details"** are manual
  (`infra/modules/github/README.md` step 1). This module does not manage `github_repository`.
- **Merge queue:** squash, `ALLGREEN`, build concurrency 50, group size 1–50, wait 15 min, timeout 60 min. These
  values are unchanged. Minimum group size 1 merges as soon as a group is green, which keeps latency low while
  volume is low. Batches still form while a group builds.
- **How the trailers reach `main`:** the contributor's single commit ends with the trailer block (`shrincs-gate`
  checks this). The merge queue squash writes `<PR title> (#n)`, a blank line, then the commit's message, so the
  block stays the last paragraph. `hygiene` finds the PRs in a merge group by the ` (#n)` suffix.
  `scripts/test/github-hygiene.test.ts` checks this message shape against `checkCommits`. It also checks that
  the "title and description" shape fails.

## Options for the owner
- Make `ci-merge-group` binding without the fork-PR deadlock by having `hygiene` read the `ci-merge-group` check
  run on the merge-group SHA and fold it into `shrincs-gate` (a hygiene change, not a ruleset change).
- For the literal REQ-751 batching, set the minimum group size to 50. A group then merges at 50 PRs or after
  15 minutes, but every merge waits up to 15 minutes.

## Consequences
- Hosted CI does not block a merge. A red `ci-merge-group` or `check` on `main` is found after the merge and fixed
  forward.
- UNVERIFIED until the first merge through the queue on `main`: that the merge queue uses the repo's squash
  preset, and the exact body GitHub writes for a single commit. The post-main check in
  `docs/runbooks/creating-main.md` runs `git interpret-trailers --parse` on the first squash commit.
- Observed on the first merge: the squash body splits `Signed-off-by:` into its own paragraph. See ADR 5093.
- Plan-visible: `module.github[0].github_repository_ruleset.main` is updated in place
  (`allowed_merge_methods`).

## Update 2026-12-10 (owner decision): Ruleset M bypass

- The owner applied by hand, and the module now encodes: Ruleset M has one bypass actor, the repository role
  **Admin** (`actor_type = "RepositoryRole"`, `actor_id = 5`), `bypass_mode = "always"`. The decision above said
  "no bypass"; that is superseded.
- Why `always`: with **Require merge queue** on, `bypass_mode = "pull_request"` did not give the admin the merge
  option. Why a bypass at all: the sole maintainer can't approve their own PR as code owner, nor be the
  non-author maintainer approval `shrincs-gate` wants on platform paths (ADR 0010 update).
- **Security trade-off.** Admin bypass "always" means an admin can merge to (or push to) `main` without any check,
  review or queue. Mitigations: a single admin (the owner); every bypass in Rule insights and the org audit log;
  the post-merge trailer audit on `main` (`docs/runbooks/creating-main.md` step 10). No App, team or workflow
  bypasses M. The normal path stays the queue (approve, `shrincs-gate` green, enqueue); the
  bypass is for the owner's own PRs.
- Plan-visible: `module.github[0].github_repository_ruleset.main` updated in place (one `bypass_actors` block
  added). If the operator's live change matches, the plan after import/refresh shows no change.

## Update (ADR 0027, 2026-12-11)
- The owner accepted ADR 0027: `ci-merge-group` is now a required check on Ruleset M (`require_ci_merge_group = true`).
  The informational status described above no longer applies to that job; `check` and `infra` stay informational.

## Update (ADR 0036, 2026-12-11)
- The first option under "Options for the owner" is taken: hygiene reads the `ci-merge-group` check run on the
  merge-group commit and completes `shrincs-gate` there only after it succeeded.
- M requires only `shrincs-gate` again (`require_ci_merge_group = false`); this replaces the ADR 0027 update above.
- "Hosted CI does not block a merge" no longer holds for `ci-merge-group` on merge groups. `check` and `infra` stay
  informational.
