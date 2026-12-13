# modules/github

The repository rulesets and the label set for the `CONTENT_REPO` (`var.content_repo`). It is applied **by hand from
the admin box** with the optional offline-key `shrincs-review-admin` App (03 §2.3 D, Q-I7). `envs/prod` wires it
only when `enable_github = true`. The provider reads its App credentials from environment variables during that
session, never from code or state. Without the admin App, apply the same settings by hand with the checklist
below. The checklist and `main.tf` describe the same rulesets. `scripts/test/github-hygiene.test.ts` checks that
they agree with each other and with the job names in `.github/workflows/ci.yml`.

Implements: 03 §2.3 D (Rulesets, CODEOWNERS interplay), §2.3 E. Requirements: REQ-541, REQ-701, REQ-751, REQ-753,
REQ-755, REQ-585. Threats: T-21, T-22, T-23, T-31. Decisions: ADR 5091 (site-current tag), ADR 5092 (rulesets, merge
queue, squash message).

## Summary

| Ruleset | Target | Bypass list | Rules |
|---|---|---|---|
| `M-main` | default branch (`main`) | repository role **Admin** (always) | no deletion, no force push; PR required (0 approvals, Code Owners review, dismiss stale approvals, squash only); `shrincs-gate` from `shrincs-review-bot` plus `ci-merge-group` from GitHub Actions until approved cutover; merge queue (squash) |
| `B1-orchestrator-branches` | `refs/heads/orchestrator/**` | team `maintainers`, App `shrincs-review-orchestrator` | restrict creations, updates, deletions; block force pushes |
| `B2-other-branches` | all branches except the default, `orchestrator/**` and `gh-readonly-queue/**` | team `maintainers` | restrict creations, updates, deletions; block force pushes |
| `T1-protected-tags-protocol` | `refs/tags/protocol-v*` | team `maintainers` | restrict creations, updates, deletions; block force pushes |
| `T1-protected-tags-site-current` | `refs/tags/site-current` | team `maintainers` | restrict creations, updates, deletions; block force pushes |

No ruleset has GitHub Actions or `shrincs-review-bot` as a bypass actor. The merge queue writes `main` itself.
The `merge-queue` Lambda only enqueues PRs (ADR 5034), and `site-publish` never writes a git ref (ADR 5091).

**M bypass (owner decision 2026-12-10, ADR 0010 and ADR 5092 "Update").** The repository role Admin bypasses M with
`bypass_mode = "always"`. The sole maintainer authors most platform PRs and cannot give the Code Owners review on
their own PR, nor be "a maintainer who is not the author". `pull_request` mode was tried first: with a merge queue
required, GitHub did not offer the bypass merge option. Security trade-off: an admin can merge to `main` without
`shrincs-gate`, review or the queue. Mitigations: every bypass shows in the
ruleset's Rule insights (Settings → Rules → Insights, filter "Bypassed") and the org audit log;
the post-merge trailer audit (`docs/runbooks/creating-main.md` step 10) flags a `main` commit without the trailers.
Contributors never get the Admin role.

**Update 2026-12-12 (ADR 0010).** There are three maintainers (`governance/maintainers.yaml`), and each holds the
Admin role. A platform PR is approved by a maintainer other than its author and goes through the merge queue. The
bypass stays as the fallback only (no other maintainer available in time, or the gate or queue itself is broken),
with the reason stated in the PR.

## Manual checklist, in this order

**Prerequisites. Do these first. Rulesets M and B2 act on whatever the default branch is now.**

0. [ ] **OWNER** `main` exists and is the **default branch** (`docs/runbooks/creating-main.md` steps 1–2). If M is
   applied while the default is still `build/2026-12-10`, M locks the build branch, and B2 (which excludes only the
   default branch) blocks pushes to `main`.
   - [ ] The team `maintainers` exists in `shrincsnet` and has the CODEOWNERS (ADR 0010). `main.tf` looks it up.
   - [ ] `shrincs-review-bot` (with Merge queues: Read, `.github/apps/README.md`) and `shrincs-review-orchestrator`
     are installed on the repo. Their App IDs are `bot_app_id` and `orchestrator_app_id`.
   - [ ] The `site-current` release exists. The first `site` run creates it, and so does its `site-current` tag.
     Ruleset `T1-protected-tags-site-current` blocks that creation for the workflow token, so either do the first
     run before step 6, or have a maintainer create the release (creating-main.md step 5).

1. [ ] **Repo → Settings → General → Pull Requests.** No ruleset field covers these settings, and `main.tf` does
   not manage them:
   - Allow merge commits: **off**. Allow rebase merging: **off**. Allow squash merging: **on**, with
     **Default commit message: "Pull request title and commit details"** (03 §2.3 D, REQ-541). Do not pick
     "Pull request title and description": the body would be the PR form, and the `Agent:`/`Task:`/
     `Signed-off-by:` trailers would be lost (ADR 5092).
   - Allow auto-merge: off (`merge-queue` enqueues PRs itself). Automatically delete head branches: on.
2. [ ] **Ruleset `M-main`** (Settings → Rules → Rulesets → New branch ruleset):
   - Enforcement: **Active**. Bypass list: **Repository admin** role, mode **Always allow** (not "For pull
     requests only", which offers no merge button while the merge queue is required).
   - Target branches: **Include default branch**.
   - **Restrict deletions** on. **Block force pushes** on.
   - **Require a pull request before merging:** required approvals **0**; **Dismiss stale pull request approvals
     when new commits are pushed** on; **Require review from Code Owners** on; most recent push approval off;
     conversation resolution off; **Allowed merge methods: Squash** only.
   - **Require status checks to pass:** **Require branches to be up to date** off. Add check **`shrincs-gate`**
     with source **`shrincs-review-bot`**, not "any source" (T-22). Add **`ci-merge-group`** with source GitHub
     Actions as a second required check (ADR 0027; production sets `require_ci_merge_group = true`).
     `ci-merge-group` requires success from both `queue-build` and `queue-test` on merge groups. Do not
     require those jobs separately or add `record-pr`, `check` or `infra` as required contexts.
     The ADR 0036 verifier requires the
     whole group workflow to succeed, including `infra`. If the picker only lists checks it has seen, open a
     test PR first so that hygiene posts `shrincs-gate` once, then come back.
   - **Require merge queue:** merge method **Squash and merge**; build concurrency **50**; minimum group size
     **1**; maximum group size **50**; wait time to meet minimum group size **15** minutes; **Require all queue
     entries to pass required checks** on (`ALLGREEN`); status check timeout **60** minutes.
3. [ ] **Ruleset `B1-orchestrator-branches`** (branch): Active; bypass **team `maintainers` (always)** and **App
   `shrincs-review-orchestrator` (always)**; include `refs/heads/orchestrator/**`; **Restrict creations**,
   **Restrict updates**, **Restrict deletions**, **Block force pushes**.
4. [ ] **Ruleset `B2-other-branches`** (branch): Active; bypass **team `maintainers` (always)**; include **all
   branches**; exclude **default branch**, `refs/heads/orchestrator/**`, `refs/heads/gh-readonly-queue/**`; the same
   four rules as B1. (From now on only maintainers can push `build/**` branches to this repo.)
5. [ ] **Ruleset `T1-protected-tags-protocol`** (tag): Active; bypass **team `maintainers` (always)**; include
   `refs/tags/protocol-v*`; Restrict creations, updates and deletions; Block force pushes.
6. [ ] **Ruleset `T1-protected-tags-site-current`** (tag): the same as step 5 with `refs/tags/site-current`. The
   only bypass is **team `maintainers`**. Check the prerequisite first: the `site-current` release exists.
7. [ ] **Labels:** applied by `enable_github`. Without the admin App, create the labels in `local.labels` by hand
   or leave them to the owner. Hygiene only sets labels that already exist.
8. [ ] **Verify** (paste the output into the infra PR):

   ```sh
   gh api repos/shrincsnet/shrincs.review --jq '{default_branch, allow_squash_merge, allow_merge_commit, allow_rebase_merge, squash_merge_commit_title, squash_merge_commit_message}'
   # expect: "main", true, false, false, "PR_TITLE", "COMMIT_MESSAGES"
   gh api repos/shrincsnet/shrincs.review/rulesets --jq '.[] | [.id, .name, .target, .enforcement] | @tsv'
   gh api repos/shrincsnet/shrincs.review/rules/branches/main --jq '.[].type'
   # expect: deletion, non_fast_forward, pull_request, required_status_checks, merge_queue
   gh api repos/shrincsnet/shrincs.review/rules/branches/main --jq '.[] | select(.type=="required_status_checks") | .parameters.required_status_checks'
   # Through validation expect both contexts, in either order: shrincs-gate (bot App ID), ci-merge-group (GitHub Actions App ID 15368).
   gh api repos/shrincsnet/shrincs.review/rules/branches/main --jq '.[] | select(.type=="merge_queue") | .parameters'
   # expect: merge_method SQUASH, grouping_strategy ALLGREEN, max_entries_to_build 50, max_entries_to_merge 50,
   #         min_entries_to_merge 1, min_entries_to_merge_wait_minutes 15, check_response_timeout_minutes 60
   ```

**[ADR 0036 canary](../../../docs/adr/0036-verified-merge-group-ci.md).** Confirm the installed bot has
Actions and merge queue read access and `workflow_run` deliveries. Validate with both
`verify_merge_group_ci = true` and `require_ci_merge_group = true`. Production rejects disabling the
native requirement. Cutover requires a separate reviewed change. Verify both source-bound checks on
`main` before disabling verification, reverting bundles or changing `ci.yml`.

**Need `main` first:** M (it targets the default branch, and the merge queue works only there), B2 (it excludes the
default branch), and the repo squash settings (they are tested by the first merge into `main`). B1 and both T1
rulesets don't depend on `main`, but apply T1-site-current only after the `site-current` release exists.

## Fork PR workflows (not in this module)

In [Settings → Actions → General](https://github.com/shrincsnet/shrincs.review/settings/actions), select
**Require approval for first-time contributors who are new to GitHub** and save. If the option is locked,
check the organisation or enterprise policy. Verify the repository setting:

```sh
gh api repos/shrincsnet/shrincs.review/actions/permissions/fork-pr-contributor-approval --jq .approval_policy
# Expected: first_time_contributors_new_to_github
```

Under this policy, established GitHub accounts can run CI on their first PR. GitHub still requires a
maintainer to approve runs for contributors it considers new to GitHub who have never had a commit or PR
merged here. Check already pending runs individually. The bot never approves runs. Ruleset M still requires
both `shrincs-gate` and `ci-merge-group` (ADRs 0027 and 0036).

## Org settings (not in this module)

These org settings are not in this module, either because the provider can't express them safely or because they
need owner identity data such as a billing email. They also feed the read-only drift check:
- Require 2FA for members, and set the base permission to Read.
- Default `GITHUB_TOKEN` permissions: restricted. Actions may not create or approve PRs.
- Require actions pinned to a full-length commit SHA.
- **No self-hosted runners** registered at all.
- No Actions secrets at repo, org or environment level.
- Secret Scanning and Push Protection on, and Private Vulnerability Reporting on.

## Squash commit message (REQ-541)

Each PR is a single commit whose message ends in the trailer block `Agent: <tool>/<model>`, `Task: <TASK-id|none>`
and `Signed-off-by: Name <email>`. `shrincs-gate` checks this (ADR 1005). With "Pull request title and commit
details", the squash commit on `main` is `<PR title> (#<n>)`, a blank line, then the commit's message, so the
trailer block stays the last paragraph. `hygiene` relies on that ` (#<n>)` suffix to find the PRs in a merge group.
UNVERIFIED: that the merge queue's squash uses the repo's default commit message setting, and the exact body
GitHub writes for a single commit. The phase-2 post-main check (`docs/runbooks/creating-main.md`) confirms both on
the first merge.

Observed on the first merge (PR #6, ADR 5093): GitHub put `Signed-off-by:` in its own final paragraph, after a
blank line, so `Agent:`/`Task:` are the paragraph before it. The preset above sets only the title (`PR_TITLE`).
The body is `COMMIT_MESSAGES` either way, and no preset keeps the three together. Accept the split shape on `main`.
`scripts/audit-main-trailers.ts` is the post-main audit that accepts it (on `main` only).

## UNVERIFIED

- `required_approving_review_count = 0` with Code Owners review: 03 §9 #4 says "no required approvals overall",
  and Code Owners review still applies to CODEOWNERS paths.
- Whether B2 should restrict `update`.
- The provider schema for `merge_queue` and `allowed_merge_methods` was checked against `integrations/github`
  6.13.0 (`tofu providers schema`). Its behaviour against the live API was not, because no plan was run.
