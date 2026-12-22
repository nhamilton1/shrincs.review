# Workflows

All hosted workflows use only the read-only `GITHUB_TOKEN`. There are no Actions secrets and no cloud credentials
(03 §2.3 D, §2.3 E). `scripts/test/workflows.test.ts` enforces these rules as part of `bun run check`.

| File | Trigger | Jobs |
|---|---|---|
| `ci.yml` | `pull_request`, `merge_group`, `push` to `main` and `build/**` | `record-pr` (PR routing and record checks), `push-scope` (pushes to `main`: is the whole push record additions?), `check-unit` (lint, typecheck, validate, Vitest), `check-e2e` (site build and Playwright), `check-rust` (the Task API: clippy, tests, recorded requests, the rules of `checker/` against its own), `check` (verdict requiring `check-unit`, `check-e2e` and `check-rust`), `queue-build`, `queue-test` and `queue-rust` (merge-group checks), `ci-merge-group` (the required merge-group verdict: every queue job succeeded), `infra` (OpenTofu formatting and offline validation; not on merge groups) |
| `site.yml` | `push` to `main` touching site templates, builder, policy/config, or dependencies (`site/**`, `policy/**`, `config/**`, `checker/**`, `package.json`, `bun.lock`, `scripts/site/**`, snapshot/archive limit scripts, `site.yml`); `workflow_dispatch`; every 4 hours (`23 */4 * * *`) when enabled (both jobs require `main`). Records reach the static site with the scheduled build while `/board/` and `/leaderboards/` hydrate live from the API | `build` (read-only, uploads `site.tgz` with 1-day retention), `site-publish` (runs no repo code; attests `site.tgz` and updates the rolling `site-current` release) |
| `site-freshness.yml` | Every 30 minutes (`15,45 * * * *`) when enabled; `workflow_dispatch` on `main` | Single job checking live `/api/v1/board`, `/api/v1/leaderboards`, and `/api/v1/leaderboards/overall/all` freshness (<=15 minutes) and published `/board/` and `/leaderboards/` static fallback HTML (<=4.5 hours, hydration markers, and live API `ledger_max_seq` not behind static HTML); no checkout or token permissions. |
| `issue-hygiene-guard.yml` | Hourly (`0 * * * *`); `workflow_dispatch` on `main` | `enforce` (sparse checkout on free `ubuntu-24.04`, `issues: write` only) backstops issue and comment hygiene. |

## Record-only PRs

`record-pr` compares the PR merge commit to its first parent over a blobless sparse checkout (`.github/` and
`bun.lock`). A nonempty diff qualifies only if every change adds a regular, non-executable file matching one of these
record formats:

- `reviews/REV-<number>.md`
- `findings/FND-<number>/reviews/REV-<number>.md`
- `findings/coverage/COV-<number>.md` or `findings/coverage/COV-LSE-<number>.md`
- `findings/FND-<number>/finding.md` or `findings/FND-<number>/withdrawal.md`
- `findings/FND-<number>/evidence/<path>` (regular `100644` files; no dotfiles or traversal segments)
- `graveyard/GRV-<number>.md`
- `leads/LEAD-<number>.md`
- `web/digests/DIG-<slug>.md`
- `graph/(code/COD|concepts/CON|implementations/IMP|spec/SPC|questions/QST)-<slug>.md`
- `explainer/modules/EXP-<slug>.md`
- `proofs/registry/PRF-<number>.md`
- `crosstest/vectors/TVS-<number>.md`

These PRs materialize the live tree from the read-only `live-pack-v1` cache (`scripts/ci-live-tree.sh`) and run
full-tree `validate` with 4 Bun workers, read-only `validation-v1` batch caches, and the same implementer context lookup
as the merge queue. Graph, explainer, proof-registry, and vector-set additions also run the `graph seed` tests against
the live records. PRs and merge groups that only add or update regular `tasks/TASK-<number>.md` proposal files
(optionally alongside record additions) emit `tasks=true` and fast-track through `validate` plus the `seed` and
`baseline-r1`/`r3`/`r4` suites without triggering full platform site builds. All other PRs (including record edits,
renames, executables, symlinks, platform paths, or an unavailable diff) and pushes run `check-unit`, `check-e2e`,
`check-rust` (aggregated into `check`) and `infra` (using sparse `infra/` checkout and shared OpenTofu provider caching).
Every job in `ci.yml` runs on standard `ubuntu-24.04` runners, and Actions caches are restored read-only on PRs and
merge groups and saved only from `refs/heads/main`. On `pull_request` and `push` to `main`, `check-e2e` installs only
`chromium-headless-shell` (`--only-shell`, reusing the runner's pre-installed Chrome system libraries without `apt-get`)
while each shard builds its fixture site (`scripts/e2e-build.sh`); `queue-build` runs a stratified live-corpus
verification build (`SITE_SAMPLE_ROUTES=1`) and `site.yml` renders and publishes the full sharded static tree on `main`.

Merge groups run `queue-build`, `queue-test` and `queue-rust`, then `ci-merge-group`, which succeeds only if all three
succeeded. All three queue jobs start from a treeless sparse checkout (`fetch-depth: 64`, `filter: tree:0`, `.github/`
and `bun.lock`) so `queue-rust` finishes in seconds on record/task groups without downloading historical trees or live
records, and `queue-build`/`queue-test` prefetch `HEAD`'s trees in one round-trip and materialize the live tree via
`live-pack-v1` + `scripts/ci-live-tree.sh`. They do not run `record-pr`, `check-unit`, `check-e2e`, `check-rust`,
`check` or `infra`.

Platform checks run across 8 jobs on `ubuntu-24.04`. `check` requires all three matrices, each with fail-fast
disabled. Fixture jobs omit only the root tasks, findings, graveyard and reviews trees; nested fixtures stay present.

- `check-unit` (2 shards: `meta`, `tests`): `meta` runs lint, typecheck, full validation with four Bun workers, and live
  Vitest suites (`LIVE_SUITES` in `vitest.config.ts`) on one shared live-tree checkout; `tests` runs `process`,
  `integration`, `fast` and `isolated` Vitest projects. Clean regular record batches use paths, kinds and blob IDs
  from the exact commit as cache keys (deserialized in parallel across workers); other batches use file bytes. Cache
  misses run the original per-record checks.
  The cache also depends on the checker, lockfile, runtime, policy and baseline pins. Cross-record checks and
  the implementer context lookup run every time.
- `check-e2e` (4 Playwright shards): `tests/e2e/shard-reporter.ts` balances parallel tests by estimated cost and keeps
  describe blocks together. The browser install reuses a lockfile-keyed download cache saved on `main`. On `build/**`
  shard 1 also builds the sampled live site.
- `check-rust` (2 shards: `rules`, `core`): `rules` compiles its Cargo targets, then generates the `content` and
  `cases` TypeScript inputs one after the other against the full live tree (each loads every record; run together
  with Cargo they exhausted the 16 GB runner), checks both, then checks out the deterministic sample and runs `generated`,
  `kat_pin` and `import_prepared`; `core` runs Clippy, library/binaries/examples/doctests, and all remaining Cargo
  integration targets discovered from Cargo metadata (running `server`'s disconnect test in isolation last). Without
  `SHRINCS_RULES_SHARD`, `cargo test --locked` still runs the complete suite.

Live platform jobs reuse Git object packs. Git checks out the current commit and fetches any missing
blobs during runtime setup. Live checks wait for the checkout to finish successfully.

`check-rust` caches the pinned toolchain and compiled `test0` dependencies on `refs/heads/main` only, by `Cargo.lock`
and compiler version. PRs and merge groups (`queue-rust`) restore that cache read-only without writing to it. Without it
the job takes longer and checks the same.

## Record-only pushes to `main` (merge train, ADR 5098)

Each `main` push has its own concurrency group by SHA. A train push can check its scope
while a platform run is active without replacing an earlier release waiting for a runner.

`push-scope` classifies a push to `main` from `github.event.before` to `github.event.after` with the same
`record-scope` step. The sparse checkout includes
the parent. For a longer batch, the classifier fetches only the `before` commit and trees, with a 30-second deadline.
It never substitutes the last commit's parent for the start of the batch. When the whole push only adds
records, as a merge-train batch does, `check` and `infra` are skipped: the train ran the record-group checks on that
exact tree before it pushed. Any other push, a new branch, or a `before` that cannot be read runs the full suite as
before. The site build is unaffected (`site.yml` only rebuilds on its push path allowlist).

In a merge group the same test decides whether the group skips lint, typecheck, the full suite, Rust checks and the
site build. A record-only or task-only group still runs `validate` and the `seed` and `baseline-r1`/`r3`/`r4` tests.

Keep the `pull_request` trigger unfiltered: GitHub needs the skipped `ci-merge-group` result for queue admission.
When changing `ci.yml`, follow [ADR 0036](../../docs/adr/0036-verified-merge-group-ci.md#rollback) and update
the verifier's `workflowBlob` with `git hash-object .github/workflows/ci.yml`.

## Rules

- Every deployment, including staging, must require both the bot's `shrincs-gate` and GitHub Actions'
  `ci-merge-group` in the live `main` rules, even with `verify_merge_group_ci = false` (ADR 0036).
- Every `uses:` is a full 40-character commit SHA from the reviewed list below, with the version as a comment.
  Bumps are normal PRs and need CODEOWNERS approval on `.github/**` (T-24).
- `permissions: contents: read` at the top. Only `site-publish` gets `contents: write`, `id-token: write` and
  `attestations: write`.
- `persist-credentials: false` on every checkout. No `pull_request_target`. A `timeout-minutes` on every job.
  No `${{ github.event.* }}` inside `run:`.
- No secret scan job: gitleaks would need an action or binary outside the pin list. GitHub Secret Scanning and
  Push Protection are on for the org.

## Reviewed action pins

| Action | Version | Commit |
|---|---|---|
| actions/cache | v6.1.0 | `55cc8345863c7cc4c66a329aec7e433d2d1c52a9` |
| actions/checkout | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` |
| actions/setup-node | v7.2.0 | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` |
| actions/upload-artifact | v7.0.2 | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` |
| actions/download-artifact | v8.0.2 | `9000827ccba6bdab643e8b6fd33ac0654aef8333` |
| actions/attest-build-provenance | v4.2.2 | `4d101475d8b20a2381f78447822ac1eab6504dd8` |
| oven-sh/setup-bun | v2.2.0 | `0c5077e51419868618aeaa5fe8019c62421857d6` |
| opentofu/setup-opentofu | v2.0.2 | `a1320f892987e89d278cc92dc5adc984fb93aca4` |

## Repository variables used by `site.yml`

`SITE_ORIGIN` (default `https://staging.shrincs.review`), `CONTENT_REPO` and `PLATFORM_REPO` (default: this
repository), `API_SNAPSHOT_URL`, `SITE_ALLOW_EMPTY_SNAPSHOT`, `SITE_SCHEDULE_ENABLED`, `CI_SITE_RUNNER` (optional
dedicated GitHub-hosted Larger Runner label for `site.yml#build`, falling back to `CI_PLATFORM_RUNNER` and then
`ubuntu-24.04`), and `CI_PLATFORM_RUNNER` (legacy fallback Larger Runner label for `site.yml#build`; `ci.yml` runs
solely on standard `ubuntu-24.04`). They are variables, not secrets.

`API_SNAPSHOT_URL` is required. In production it is `https://shrincs.review/api/v1/snapshot` (or
`https://shrincs.review/api/v1/snapshot/site`). It must be `https` and end in `/api/v1/snapshot` or
`/api/v1/snapshot/site`, or the build fails at once (on 2026-12-12 a mistyped value published an empty site four
times).

Deploy `webhook-ingest` and `site-deployer` with schedule support before setting `SITE_SCHEDULE_ENABLED=true`.
This enables both scheduled builds and scheduled freshness checks. Manual dispatch remains available on `main`.
Subscribe to Actions failure notifications for `site freshness`. The monitor checks both the live API freshness
endpoints and the published static fallback timestamps and hydration markers, not workflow success. Like the rebuild,
it can run late if the Actions scheduler is delayed.

## API snapshot

Owner decision, 2026-12-12 (ADR 5097): a site build never publishes an empty site because the API is down, and
never stops publishing while a good snapshot exists. `scripts/ops/site-snapshot-source.ts` decides:

| Case | Build |
|---|---|
| `API_SNAPSHOT_URL` returns a valid snapshot at most five minutes old (3 attempts) | Uses it. |
| The API only returns older valid data | Publishes with a `Stale API snapshot` warning using the newest valid snapshot available from the API or the published site. |
| Fetch fails or the snapshot is invalid, and the published site has one | Uses the snapshot the published site was built from, adds a `Stale API snapshot` warning, and publishes. Pages show that snapshot's older time. |
| Neither | Fails. Nothing is published; the live site stays as it is. |
| `API_SNAPSHOT_URL` unset, or not `https://…/api/v1/snapshot` or `https://…/api/v1/snapshot/site` | Fails at once. |

"Valid" is a shape check: the schema string, `generated_at`, `status`, and the `tasks`, `leases`, `audit`, `ledger`,
`people`, `intake` and `orchestrator_runs` arrays. `tasks` may not be empty once `tasks/` has records or the last
good snapshot had tasks. `people` may not be empty once there are ledger entries or leases, or the last good snapshot
had people. Both sources must have valid status, task, person and ledger records and a timestamp no more than
one minute in the future. The five-minute age limit applies only to fresh fetches, never to the fallback.

The last good snapshot comes from the `site-current` release: every build stores the snapshot it used gzipped at
`_build/api-snapshot.json.gz` inside `site.tgz` (and so on the site, for example
`https://shrincs.review/_build/api-snapshot.json.gz`; `site-snapshot-source.ts` also falls back to legacy plain
`_build/api-snapshot.json` during transition). The build downloads `site-current.json` and `site.tgz` in a step
that runs no repo code, and uses the snapshot only if `site.tgz` matches the pointer's digest. A fallback build
stores the same older snapshot, so the next build can fall back again. Builds published before this change carry no
snapshot, so the first build after it needs the API.

The empty snapshot is used only when explicitly allowed: the repository has no `SITE_ORIGIN` variable (an
unconfigured project), or `SITE_ALLOW_EMPTY_SNAPSHOT=true` (the very first build of an empty project, before the API
serves). Never set either in production. Local builds (`bun run build` without `API_SNAPSHOT`) still use the empty
snapshot.

**A `Stale API snapshot` warning or a failed build:** check `curl -sS https://shrincs.review/api/v1/snapshot | jq
.generated_at` and the variable (`gh variable list -R shrincsnet/shrincs.review`). Once the API answers, rerun the
`site` workflow with `workflow_dispatch` on `main` (a re-run of an old run reuses its old variables).

## The `site-current` release

`site-publish` keeps one release, `site-current`, with three assets:

- `site.tgz`: the built site.
- `site.tgz.sigstore.json`: the Sigstore bundle of the build-provenance attestation.
- `site-current.json`: `{"sha": "<commit>", "run_id": <run>, "digest": "sha256:<hex of site.tgz>"}`.

The `site-deployer` Lambda (`infra/lambdas/site-deployer/`) verifies the bundle before it syncs the site to S3.

`site-publish` changes release assets only. It never moves the `site-current` git tag, which Ruleset
`T1-protected-tags-site-current` protects with maintainers as the only bypass (ADR 5091). The first run creates the
release. Once T1 is on, a maintainer creates it if it is ever missing (`docs/runbooks/creating-main.md`).

`site-publish` updates the pointer only when the commit is ahead of the published one, or is the same commit with a
different `site.tgz`, and the run ID is newer. Start a fresh dispatch rather than re-running an old job.
If an interrupted upload leaves assets but no pointer, restore the last verified pointer from the corresponding
attested run before dispatching again. An empty release is accepted for bootstrap.

**Private repo:** Artifact Attestations on a private repository need GitHub Enterprise Cloud. Without it
`site-publish` fails before the public flip; use the operator-only fallback `scripts/site/deploy-manual.sh` (it skips
attestation) until then.
