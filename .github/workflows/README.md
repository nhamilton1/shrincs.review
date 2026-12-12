# Workflows

All hosted workflows use only the read-only `GITHUB_TOKEN`. There are no Actions secrets and no cloud credentials
(03 §2.3 D, §2.3 E). `scripts/test/workflows.test.ts` enforces these rules as part of `bun run check`.

| File | Trigger | Jobs |
|---|---|---|
| `ci.yml` | `pull_request`, `merge_group`, `push` to `main` and `build/**` | `check` (the full suite, as in `scripts/check-all.sh`; not on `merge_group`), `ci-merge-group` (fast batch verification, `merge_group` only), `infra` (`tofu fmt -check`, `init -backend=false`, `validate` for `infra/bootstrap` and `infra/envs/prod`) |
| `site.yml` | `push` to `main`; `workflow_dispatch`; every ten minutes when enabled (both jobs require `main`) | `build` (read-only, uploads `site.tgz`), `site-publish` (runs no repo code; attests `site.tgz` and updates the rolling `site-current` release) |
| `site-freshness.yml` | Every ten minutes; `workflow_dispatch` | Checks the published board and leaderboard HTML for snapshots over 15 minutes old; no checkout or token permissions. |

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
| actions/checkout | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` |
| actions/setup-node | v7.2.0 | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` |
| actions/upload-artifact | v7.0.2 | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` |
| actions/download-artifact | v8.0.2 | `9000827ccba6bdab643e8b6fd33ac0654aef8333` |
| actions/attest-build-provenance | v4.2.2 | `4d101475d8b20a2381f78447822ac1eab6504dd8` |
| oven-sh/setup-bun | v2.2.0 | `0c5077e51419868618aeaa5fe8019c62421857d6` |
| opentofu/setup-opentofu | v2.0.2 | `a1320f892987e89d278cc92dc5adc984fb93aca4` |

## Repository variables used by `site.yml`

`SITE_ORIGIN` (default `https://staging.shrincs.review`), `CONTENT_REPO` and `PLATFORM_REPO` (default: this
repository), `API_SNAPSHOT_URL` (required except on unconfigured staging), and `SITE_SCHEDULE_ENABLED`.
These are variables, not secrets. A failed snapshot check stops publication; the last good site stays up.
Deploy `webhook-ingest` and `site-deployer` with schedule support before setting `SITE_SCHEDULE_ENABLED=true`.
Subscribe to Actions failure notifications for `site freshness`. The monitor checks the public timestamps,
not workflow success. Like the rebuild, it can run late if the Actions scheduler is delayed.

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
