# Production releases (maintainers)

This is the handoff for an authorized maintainer. It grants no permissions to review agents.
The owner runs the privileged step in a dedicated, agent-free terminal on the admin box.
Never send keystrokes to that terminal, read its scrollback, or collect login codes, state or plans.
Keep account settings, SSO profiles, real `launch.tfvars`, receipts and artifacts out of Git.

## Pin once

1. Pick **one merged platform commit** with a green `ci.yml` push run on upstream `main`.
   Record the full SHA and numeric run ID. `push-scope` alone is not full CI. Later record merges
   sync independently (ADR 0031); don't repin mid-release. If platform code changed, review it
   for a separate release. Do not trigger release builds on PRs or pushes.
2. On the admin box, use a clean detached worktree of the existing trusted clone at that SHA.
   Fetch enough history to include both installed commits; a fixed clone depth can be too short.
   Use Bun 1.4.5, OpenTofu 1.13.11, AWS CLI v2, GNU tar and util-linux `flock`. Install the
   pinned AWS SDK clients and other dependencies with `bun install --frozen-lockfile --ignore-scripts`.
   Run offline checks with `bun run test scripts/test/release.test.ts`. Keep a single **authoritative** private
   `infra/envs/prod/launch.tfvars` across worktrees. Pass its absolute path as `$LAUNCH`.
   Both hosts need quoted Git versions and archive SHA-256 pins. Compare with current hosts
   and the last operator's handoff before preparing.

## Prepare without admin credentials

```sh
bun run release:prepare --sha "$SHA" --launch "$LAUNCH" --infra-base "$LAST_INFRA_SHA" --scope-only
```

This compares each host to its own pin. A missing ancestor, dirty checkout or ambiguous pin
stops preparation. Use the full SHA of the last verified infrastructure apply for `--infra-base`,
which can differ from both hosts. Review flagged files before the operator logs in. The list
is advisory; live drift and resource actions still require the complete production plan.
The train also bundles checker, shared host and gate code; keep the input
lists in `scripts/release/release-bundle.ts` current when those imports change.
Lambda zips are cheap to regenerate; the plan determines which functions change.

For an API change, build **only on request** with `bun run package:rust-api` from the same
checkout on a trusted Docker builder. Prefer a separate builder. Transfer the ARM64 binary
to the packaging machine and verify its SHA-256 against the builder's output. Reuse a trusted
binary across commits only when the packager accepts its source digest, architecture and
migrations. Always rebuild the host archive for a new API release: it includes the pinned content.
Stage the [pinned Litestream writer](host/README.md#build-admin-machine-bun-145) in `dist/cache/`
before packaging. Keep the upstream reader for recovery checks.

```sh
bun run release:prepare --sha "$SHA" --ci-run "$RUN" --launch "$LAUNCH" --infra-base "$LAST_INFRA_SHA" \
  --rust-api "$BINARY" --rust-sha256 "$BINARY_SHA256"
```

Omit both Rust options for train/Lambda-only changes. `--build-rust` instead requests the
pinned Docker build on the packaging machine when needed. It overlaps Rust with Lambda and
train packaging. The host packagers share a download cache and run in sequence. Record the printed SHA-256 of
`dist/release.json` as `$MANIFEST_SHA256` from this trusted build. Keep this worktree private.

## One operator session

Use a clean login shell on the designated box. Set the variables below from private operator
configuration. `$SSO_CONFIG` is an absolute path to an AWS **configuration** file containing
the release SSO profile, not credentials. The tool isolates the CLI cache and plan in tmpfs.

```sh
release_args=(--manifest-sha256 "$MANIFEST_SHA256" --launch "$LAUNCH"
  --admin-id "$ADMIN_INSTANCE" --account "$ACCOUNT_ID"
  --config "$SSO_CONFIG" --profile "$SSO_PROFILE")
bun run release:preflight "${release_args[@]}"
```

Preflight checks the admin machine, tools, SSO profile settings, checkout, CI run, pins and
archives without signing in. The deploy command repeats it automatically. In the dedicated
operator terminal, the only command needed after preparation is:

```sh
bun run release:deploy "${release_args[@]}"
```

Complete MFA. Review **the actual saved production plan**, its hash, all function changes,
the host targets, old/new archive hashes and restart order. Compare any live hash drift with
the other operator's release before approving. Reject unexplained changes. Type the displayed
`DEPLOY <version>` only to approve this plan and these host actions. A restart interrupts API
availability while content imports; a train batch may retry.

- Routine releases support the launched API and live train, in-place Lambda **code** updates, the
  equivalent single-target auto-reviewer invocation grant and host pin changes. Live Lambda
  code must match prior state, even for planned updates. The full production plan runs without
  targeting. Only the local zip hash and provider-computed code metadata may change.
  Configuration changes (including roles, environment, timeouts and zip paths) are separate
  migrations. The guard lists unsupported resource and output changes together. Other infrastructure changes,
  replacements, imports and output changes require separate owner review under the applicable
  [runbook](docs/runbooks/). Never suppress them by editing state or narrowing the plan.
- In particular, migrate the isolated train verdict and its read-only broker, invocation grants
  and train IAM together **before** routine releases. Existing hosts ignore cloud-init changes:
  reconcile `HYGIENE_FUNCTION_NAME` in `train.env` and restart the train under the
  [train runbook](../docs/runbooks/merge-train.md). Verify the live process and a verdict.
- Before an API restart, confirm replication is advancing without errors and the
  [isolated restore drill](docs/runbooks/api-release.md#isolated-restore-drill) passed within the
  last hour. This is an operator prerequisite. The tool checks for a nonempty WAL upload from the active Litestream generation
  within five minutes, the snapshot job, a retained snapshot started
  within 45 minutes and idle snapshot/export jobs. It waits up to 16 minutes per readiness
  check for running jobs, then rechecks backup freshness. Before each install it rechecks
  public health, the host, Lambda revisions, state and launch pins even if the jobs were idle. A failed
  snapshot stops the release. The snapshot writer runs `integrity_check`
  before upload. An export is not a database backup. If snapshots fail, repair them first;
  a future release's resource limits cannot protect this restart.

### One-time broker concurrency migration (#118195)

When preparing the first release that includes #118195, review the change to
`infra/modules/github-app-broker/variables.tf` separately. Check the account can reserve
six more concurrent executions before the two reductions land. Check that train and
reporter traffic can tolerate the lower limits. For this migration only, append
`--migration broker-concurrency` to `release_args` before preflight and deploy.

The full saved plan must include all three in-place broker updates: **reporter 5→3,
train 5→2, train-verdict 2→8**. No other changes to those functions are accepted.
Review the migration and the normal release actions in the same operator session.
Only approve both by typing `MIGRATE BROKERS AND DEPLOY <version>`. The tool checks
the old reservations against AWS and state, rechecks AWS after approval and verifies
all three new values before host activation and during `release:verify` with the flag.

If the apply is interrupted, reconcile the actual reservations with state first. A
partial migration requires separate review and a fresh plan. Once all three new values
are confirmed, omit the flag to resume the normal deploy. To roll back the reservations,
review a new full plan restoring the prior limits; do not replay the forward migration.

## Verify, resume or roll back

The deploy command verifies the running binaries and installed files against the stored
archives, launch pins, live Lambda hashes, local health and audit, and public API and leasing.
After a cold start, the audit check retries one empty reply or timeout. It still requires
`"ok": true` from the same process. A failed audit or a process restart stops the release.
It reports the **independent** site's deployed SHA/time; compare that with the site workflow,
not the backend SHA. Check the CLI logout and isolated session cleanup messages even on error.
For a separate recheck, run `bun run release:verify "${release_args[@]}"` on the admin box.
Follow [API release monitoring](docs/runbooks/api-release.md#watch-after-a-release), including
content sync and the restore drill, and confirm train progress and the next export.

The private receipt under `~/.local/state/shrincs-releases/` records timing, plan digest,
host targets, Lambda hashes, acknowledged install command IDs, pin saves, logout and cleanup.
It contains no credentials or plan contents. Cancellation gives child processes 30 seconds
to stop before forced termination. After an interrupted apply, check the state lock, actual
resources and state before attempting a new plan.

`pending-install.json` in that directory blocks further deployments across worktrees until
the host is verified and its pin saved. Only SSM status reads retry. If interrupted:

1. Match the marker's plan hash and instance to the receipt. Inspect the `install-submitted`
   command ID in SSM. A lost reply may leave **no ID**; check command history for the
   instance and submission time. An empty first lookup does not prove nothing was sent.
2. Keep the marker while delivery or completion is uncertain. Once settled, compare the
   live release, archive checksum, running files, health, pins, Lambda hashes and state.
   Reconcile the pin to the verified release or complete rollback. `release:verify` remains
   available with a pending marker.
3. Only after reconciliation, archive the marker beside the receipt under a distinct name.
   Never clear it just to retry an installation.

Rerun `release:deploy` with the same manifest for a fresh plan
and approval. Verified host pins already saved are skipped; existing immutable uploads must
match byte for byte. If a host switched before its pin was saved, reconcile the running version
with the verified archive before resuming. For unrelated drift, prepare afresh.
For a failed activation use the [API rollback](docs/runbooks/api-release.md#go-back) or the
[previous train archive](train-host/README.md), reconcile pins and verify again. Review a new
saved plan for any Lambda rollback. Never replay an old approval.
