# infra/host — API host release

Everything that goes into the API host release tarball apart from the bundled code. The tarball is built on the
admin machine by `bun run package` (scripts/package/) and installed on the API host by `host/install.sh`, which the
cloud-init of `modules/web-host` runs. Decisions: ADR 5010 (content and layout), 5011 (binary pins), 5012 (no AWS
SDK on the host), 5013 (API host runtime contract), 5100 (the API is one Rust program; releases and the way back).

## Build (admin machine, Bun 1.4.5)

Before packaging the API, put the reviewed `litestream-writer-<sha256>` in `dist/cache/`.
Reuse that file across worktrees; packaging checks its digest and architecture. To rebuild it on
a trusted builder, run `bash scripts/package/build-litestream-writer.sh /path/to/litestream`
with a clone of `benbjohnson/litestream` containing v0.3.13, Go 1.23.6 and Zig 0.15.2.
The reference build used macOS arm64 and Homebrew Zig 0.15.2_1. Toolchain paths can affect
the binary. A digest mismatch stops the build; changing a pin requires separate review.
Transfer only the verified cache file to the packaging worktree. The upstream release
asset is still required for restores.

    bun run package:rust-api                            # bin/shrincs-api for the host, in a container (needs Docker)
    bun run package                                     # Lambda zips + host tarball, version = short git SHA
    bun run package -- --lambdas-only                   # dist/lambda/<name>.zip + manifest.json only
    bun run package -- --host-only --litestream ~/dl/litestream-v0.3.13-linux-arm64.tar.gz
    bun run package -- --host-only --download-litestream --version 2026-12-10a

Outputs:

| Path | Meaning |
|---|---|
| `dist/rust-api/shrincs-api` | the Task API for arm64, the same file from every machine (`scripts/package/rust-api.Dockerfile`) |
| `dist/lambda/<name>.zip` | one per `infra/lambdas/<name>/main.ts`; `index.mjs` plus `worker.mjs` when `infra/lambdas/<name>/worker.ts` exists, handler `index.handler`, Node 22 ESM |
| `dist/lambda/manifest.json` | name, zip, sha256, `base64_sha256` (OpenTofu `source_code_hash`), `REQUIRED_ENV` |
| `dist/api-host/api-host-<version>.tar.gz` | the release (reproducible: sorted entries, mtime 0, uid/gid 0) |
| `dist/api-host/api-host-<version>.tar.gz.sha256` | `sha256sum -c` format |
| `dist/api-host/manifest.json` | version, git commit, sha256, bytes, bun and Litestream versions, sha256 of `bin/shrincs-api` |

The packager **refuses** to build when `bin/shrincs-api` is missing, is for another machine, or was built from other
sources than the checkout. It also refuses when the Bun npm tarball fails the pinned SRI integrity or binary sha256, or when
the Litestream asset does not match `pins.json`. The Litestream 0.3.13 pin was set on 2026-12-10 from the
official release asset (see `verified` in `pins.json`). Upstream publishes no checksum for it, so it is a
trust-on-first-use (TOFU) pin. Litestream 0.5.x publishes checksums; moving to it is PROPOSED in ADR 0013 (owner: stay on 0.3.13 for now).

Release layout (`api-host-<version>/`): `bin/bun`, `bin/litestream` (stock reader),
`bin/litestream-writer` (replication only), `bin/shrincs-api` (`rust-api/`),
`app/hostctl.js` (`infra/host/src/hostctl.ts`), `content/` (every git-tracked repo file: the
API reads `config/`, `policy/`, `governance/`, `tasks/`, `protocol/` and record files at runtime), `host/` (this
directory without `src/`), `release.json`, `SHA256SUMS`.

## Install (on the host, as root)

    tar -xzf api-host-<version>.tar.gz -C /tmp
    /tmp/api-host-<version>/host/install.sh            # add --no-start to stage without (re)starting

`install.sh` is idempotent. It verifies `SHA256SUMS`, validates `/etc/shrincs/api.env`, creates the system user
`shrincs` and `/var/lib/shrincs` (0750; SQLite in WAL mode, `export/`, `tmp/`), copies the release to
`/opt/shrincs/releases/<version>`, renders `/etc/shrincs/litestream.yml`, installs and enables the units, switches
`/opt/shrincs/current` atomically, restarts, waits for `http://127.0.0.1:$API_PORT/healthz`, and keeps the release before and the
three newest others. Before it changes anything, it runs `shrincs-api ctl check` of the new release on the host.

It waits 300 seconds on a first boot, 120 on a host that was healthy (`SHRINCS_HEALTHZ_TIMEOUT` sets another limit). An upgrade
that fails goes back to the release before by itself. By hand: `sudo shrincs-release back` (runbook
`infra/docs/runbooks/api-release.md`).

| Unit | What |
|---|---|
| `shrincs-api.service` | `bin/shrincs-api` on `0.0.0.0:$API_PORT`. `ExecStartPre` = `hostctl fetch-secrets` writes `/run/shrincs/api-secrets.env` (tmpfs, 0600, removed once the service has started). Hardened: `NoNewPrivileges`, `ProtectSystem=strict`, `PrivateTmp`, `ReadWritePaths=/var/lib/shrincs` only, empty capability set, `MemoryMax=24G`, `Restart=always` |
| `litestream.service` | `litestream-writer replicate`, 60 s sync to `s3://$BACKUP_BUCKET/backups/web-wal/` (`max-checkpoint-page-count: 0` selects `PASSIVE`). Only the sequence write after a passive checkpoint retries SQLite busy, with 25 ms backoff and a 40 s context deadline. A persistent lock remains an error. |
| `shrincs-snapshot.timer/.service` | every 15 min: `VACUUM INTO` + `integrity_check` + zstd → `s3://$BACKUP_BUCKET/backups/web-snapshots/YYYY/MM/DD/api-<ts>.sqlite.zst` with a 30-day Governance Object Lock, `If-None-Match: *`; hardened with `MemoryMax=12G`, `TimeoutStartSec=2400` |
| `shrincs-export.timer/.service` | every 15 min (offset 7 min): `shrincs-api ctl export` writes the files (streaming audit and ledger rows to disk), `hostctl export` sends them → `s3://$SITE_BUCKET/data/api/<kind>-<sha256>.json` (immutable), then `data/api-manifest.json` last, then deletes up to 2,000 `data/api/` exports that neither that manifest nor the one before it names and that are over 1 h old (the bucket is versioned: noncurrent versions expire after `site_noncurrent_retention_days`); hardened with `MemoryMax=8G`, `TimeoutStartSec=600` |

Uploads from the host: `app/hostctl.js` is a small Bun program with a hand-written SigV4 signer (tested against the
AWS published vectors) and `fetch`; credentials come from the instance role over IMDSv2. No AWS CLI or SDK is
needed on the host. S3 goes direct through the gateway endpoint; Secrets Manager goes through `HTTPS_PROXY`.

## `/etc/shrincs/api.env` contract (cloud-init must write exactly this)

Plain `KEY=VALUE` lines, no quotes, no secret values (install.sh refuses the four secret names). Example:
[`api.env.sample`](api.env.sample).

| Key | Required | Meaning |
|---|---|---|
| `API_PORT` | yes | TCP port the API listens on, on `0.0.0.0` (1024–65535; default 8080). The CloudFront VPC origin targets it over HTTP |
| `SITE_ORIGIN` | yes | Public origin, e.g. `https://staging.shrincs.review` (launch: `https://shrincs.review`). Used for OAuth callback and links |
| `API_BASE` | no | Public API base (default `$SITE_ORIGIN/api/v1` in the export; the API falls back to `config/project.json`) — set it |
| `CONTENT_REPO` | yes | `shrincsnet/shrincs.review` (ADR 0001; configuration) |
| `PLATFORM_REPO` | yes | `shrincsnet/shrincs.review` |
| `AWS_REGION` | yes | e.g. `us-east-1` |
| `HTTPS_PROXY` | yes | Egress proxy, `http://<proxy private IP>:<port>` |
| `NO_PROXY` | yes | Must contain `169.254.169.254` and `.s3.<region>.amazonaws.com` (+ `s3.<region>.amazonaws.com`, `s3.amazonaws.com`, `.s3.amazonaws.com`, `localhost`, `127.0.0.1`) so S3 never goes through the proxy |
| `AWS_S3_US_EAST_1_REGIONAL_ENDPOINT` | no | If set, must be `regional`; litestream.service and the install-time restore set it anyway so Litestream uses the regional S3 endpoint (gateway endpoint), not the global one |
| `BACKUP_BUCKET` | yes | Backups bucket name (Litestream WAL + snapshots) |
| `SITE_BUCKET` | yes | Site bucket name (data export under `data/`) |
| `SECRET_ARNS` | yes | `NAME=arn,NAME=arn,...`; must cover `GITHUB_CLIENT_SECRET`, `INTERNAL_HMAC_KEY`, `ADDRESS_HASH_KEY`, `BOT_REQUEST_KEY`; may add `GITHUB_APP_READ_TOKEN`. Each secret's `SecretString` is the bare value (charset `[A-Za-z0-9+/=._~:@-]`) |
| `DB_PATH` | yes | `/var/lib/shrincs/api.sqlite` (must be `/var/lib/shrincs/<name>.sqlite`) |
| `SQLITE_WAL_AUTOCHECKPOINT` | no | Pages of WAL before SQLite auto-checkpoints; `shrincs-api.service` defaults to `0` so Litestream owns WAL checkpointing |
| `GITHUB_CLIENT_ID` | yes | `shrincs-review-login` client ID (not secret) |
| `CONTENT_ROOT` | no | Default `/opt/shrincs/current/content` (the content snapshot in the release) |
| `CONTENT_STATE_DIR`, `CONTENT_SYNC_INTERVAL_SECONDS`, `CONTENT_SYNC_MIN_GAP_SECONDS`, `CONTENT_SYNC` | no | Content sync from main (ADR 0031); defaults in the unit / code, see below |
| `ADMIN_HTTP_CONTROLS` | no | `1` serves `POST /api/v1/admin/control` and `GET /api/v1/admin/controls` over HTTP; default off (ADR 0030) |
| `BROKER_REPORTER_FUNCTION_NAME`, `ISSUE_FILER` | no | Bug reports file through `<prefix>-broker-reporter` (bot App, `{issues: write}`); `ISSUE_FILER=0` turns filing off (manual fallback). Unset name: manual fallback |
| `AUTO_REVIEW_FUNCTION_NAME`, `AUTO_REVIEW_MODELS`, `AUTO_REVIEW_MODEL`, `AUTO_REVIEW` | no | Automatic review (ADR 0035): `<prefix>-auto-reviewer` (tofu output `auto_reviewer_function_name`; added by hand, not by user data). `AUTO_REVIEW_MODELS` (comma-separated panel) wins over `AUTO_REVIEW_MODEL`. `AUTO_REVIEW=0` turns it off. Unset name: off |
| `RELEASE_VERSION`, `RELEASE_FILE` | no | Release shown in bug reports; the unit sets `RELEASE_FILE=/opt/shrincs/current/release.json` |
| `PROTOCOL_VERSION`, `MINISIGN_PUBKEY`, `JOB_QUOTA_PER_DAY` (5), `SNAPSHOT_LOCK_DAYS` (30), `SECRETS_FETCH_ATTEMPTS` (8; backoff 2, 4, 8, 16, 30 s ...) | no | Overrides |

## IAM and network the host role needs (for the HCL owner)

- `secretsmanager:GetSecretValue` on exactly the ARNs in `SECRET_ARNS` (+ `kms:Decrypt` via Secrets Manager if a CMK is used), reached through the proxy: allow-list `secretsmanager.<region>.amazonaws.com`.
- S3 `PutObject` (+ `PutObjectRetention`) on `backups/web-snapshots/*`; Litestream also needs `GetObject`, `DeleteObject` on `backups/web-wal/*` and `ListBucket` with prefix `backups/web-wal/`.
- S3 `PutObject` on `data/api/*` **and** `data/api-manifest.json` in the site bucket (the manifest sits next to `data/content-manifest.json`, 03 §2.3 A), plus `DeleteObject` on `data/api/*.json` and `ListBucket` with prefix `data/api/` for the export GC (never `data/api/merge-train/*`).
- Ingress: `API_PORT`/tcp from the CloudFront VPC origin only. Egress: the proxy port, the S3 prefix list, IMDS.
- cloud-init: fetch the tarball and `.sha256` (e.g. from the backups/releases bucket via the gateway endpoint), `sha256sum -c`, write `api.env`, run `install.sh`.

## Operations

- Restore test: use the [isolated restore drill](../docs/runbooks/api-release.md#isolated-restore-drill). A local replay on the serving machine can exhaust disk space and delay the writer.
- Logs: `journalctl -u shrincs-api -u litestream -u shrincs-snapshot -u shrincs-export`.
- Content refresh: see "Content sync from main" below (ADR 0031). A release is no longer needed for new merges.

### API worker and shutdown alarms

`shrincs-api.service` writes to the systemd journal. **Check delivery first:** the stock host provisions
`/<name_prefix>/api-host` and grants the instance role log writes. `modules/web-host/cloud-init.yaml.tftpl` installs
`/usr/local/sbin/shrincs-alert-shipper` (`shrincs-alert-shipper.service`), which follows `_SYSTEMD_UNIT=shrincs-api.service`
across restarts and ships only the six sanitized markers watched by CloudWatch metric filters to that group through the
egress proxy, keeping all error details local: `ALERT api-worker-failed`, `ALERT api-shutdown-failed`,
`ALERT content-sync-failed`, `ALERT bug-report-record-failed`, `ALERT auto-review-failed`, and
`ALERT auto-review-budget-exhausted`.
For example, with Fluent Bit's systemd input and a writable cursor directory (substitute the actual prefix):

```ini
[INPUT]
    Name systemd
    Tag api.alert
    Systemd_Filter _SYSTEMD_UNIT=shrincs-api.service
    DB /var/lib/fluent-bit/api-alert.db
    Read_From_Tail On
[FILTER]
    Name grep
    Match api.alert
    Regex MESSAGE ^ALERT (api-worker-failed|api-shutdown-failed|content-sync-failed|bug-report-record-failed|auto-review-failed|auto-review-budget-exhausted)([ :]|$)
[FILTER]
    Name modify
    Match api.alert
    Condition Key_value_matches MESSAGE ^ALERT api-worker-failed
    Set marker ALERT api-worker-failed
[FILTER]
    Name modify
    Match api.alert
    Condition Key_value_matches MESSAGE ^ALERT api-shutdown-failed
    Set marker ALERT api-shutdown-failed
[FILTER]
    Name modify
    Match api.alert
    Condition Key_value_matches MESSAGE ^ALERT content-sync-failed
    Set marker ALERT content-sync-failed
[FILTER]
    Name modify
    Match api.alert
    Condition Key_value_matches MESSAGE ^ALERT bug-report-record-failed
    Set marker ALERT bug-report-record-failed
[FILTER]
    Name modify
    Match api.alert
    Condition Key_value_matches MESSAGE ^ALERT auto-review-failed
    Set marker ALERT auto-review-failed
[FILTER]
    Name modify
    Match api.alert
    Condition Key_value_matches MESSAGE ^ALERT auto-review-budget-exhausted
    Set marker ALERT auto-review-budget-exhausted
[OUTPUT]
    Name cloudwatch_logs
    Match api.alert
    region us-east-1
    log_group_name /<name_prefix>/api-host
    log_stream_prefix journal-
    log_key marker
    auto_create_group false
```

Compare a new journal occurrence with the corresponding log event and `Shrincs/Api` (`ApiWorkerFailed`,
`ApiShutdownFailed`) or `Shrincs/AutoReview` (`auto-review-failed`, `auto-review-budget-exhausted`) metric. Until
verified, monitor directly with `journalctl -fu shrincs-api -g 'ALERT (api-(worker|shutdown)-failed|auto-review-(failed|budget-exhausted))'`.

- `ALERT api-worker-failed`: inspect `stage` and `error`. For `sweep`, check SQLite locks, disk space and the
  last policy import; verify overdue leases expire after the next 30-second pass. Dispatch still runs and
  `/healthz` can stay green. For `export`, check the configured export directory's space and permissions,
  then verify fresh files after the next 15-minute pass. The separate `shrincs-export.timer` publishes to S3.
  For `outage-grace` (startup, before listening), check SQLite and disk space, then verify the next 30-second
  pass logged no further failure and that active leases were extended (audit `lease.extend` with
  `reason=outage-grace`). Requests in between sweep without the grace, so check for leases expired just after start.
- `ALERT api-shutdown-failed`: inspect the suffix for an HTTP (8s) or worker (5s) drain timeout, forced stop (1s)
  or database close failure. Correlate with `journalctl -u shrincs-api --since '15 minutes ago'`, verify the replacement is
  healthy if a restart was expected, and check outstanding reviews and content sync for interrupted work.

## Content sync from main (ADR 0031)

The API keeps its content current between releases. On every `push` to `main` (webhook, `after` SHA) and every
`CONTENT_SYNC_INTERVAL_SECONDS` (default 150) it fetches the public repo at that commit through the egress proxy
(`api.github.com` → `codeload.github.com`), unpacks it into `/var/lib/shrincs/content/<sha>/`, verifies it (top
directory names the SHA; the API's own loader accepts it), imports it, and only then points
`/var/lib/shrincs/content/current` at it and rewrites `state.json`. A failed fetch, verify or import keeps the last good
content.

| Variable | Default | Meaning |
|---|---|---|
| `CONTENT_STATE_DIR` | `/var/lib/shrincs/content` | Versioned content, `current` symlink, `state.json` |
| `CONTENT_SYNC_INTERVAL_SECONDS` | `150` | Fallback timer (minimum 30); a poll inside the gap below waits for the gap to pass |
| `CONTENT_SYNC_MIN_GAP_SECONDS` | `300` | Least time from the end of one run to the start of the next; pushes inside it collapse into one run of the latest main |
| `CONTENT_SYNC` | on | `0` disables the sync (the API then serves the release content only) |
| `SHRINCS_CONTENT_SYNC_MAX_ENTRIES` | `2000000` | Optional override for maximum tarball entries before unpack (clamped `10000..=10000000`) |
| `SHRINCS_CONTENT_SYNC_MAX_BYTES` | `17179869184` (16 GiB) | Optional override for maximum uncompressed tarball bytes before unpack (clamped `64 MiB..=64 GiB`) |

- Which commit is live: `cat /var/lib/shrincs/content/state.json`; `readlink /var/lib/shrincs/content/current`.
- Failures: `journalctl -u shrincs-api | grep 'ALERT content-sync-failed'`; audit op `content.sync` (state `failed`).
- Boot: the newer of the release content (`release.json` `git_commit_date`) and the synced content; then an
  immediate sync to the latest main. `shrincs-admin` and the export use the same choice.
- Force a sync now: send a `push` event, or restart the API (`systemctl restart shrincs-api`).
- Roll back to the release content: set `CONTENT_SYNC=0` in `/etc/shrincs/api.env` and restart.

## Operator admin controls (ADR 0030)

`install.sh` installs `host/shrincs-admin.sh` as `/usr/local/sbin/shrincs-admin`. It runs the current release's
`bin/shrincs-api ctl` as `shrincs` with the service environment (`systemd-run --pipe --wait`, so each call is in the journal):

```
aws ssm start-session --target <api-instance-id>
sudo shrincs-admin controls                                              # listing (private)
sudo shrincs-admin control pause  --reason "<why>" scope=global          # emergency pause (also kind:<k>, task:<id>)
sudo shrincs-admin control resume --reason "<why>" scope=global
sudo shrincs-admin control mode   --reason "<why>" mode=degraded-no-leases
sudo shrincs-admin control cap    --reason "<why>" scope=tier:T1 leases=1
sudo shrincs-admin control clear-lease-penalty --reason "<why>" person=<id>
sudo shrincs-admin control reimport --reason "<why>"
```

`sudo shrincs-admin auto-review …` has the commands of automatic review (ADR 0035). Each command is one short transaction beside
the running server. Same validation as the HTTP route; every call (accepted or refused) adds an `operator_audit` row with actor
`operator:ssm` (`--operator <name>` gives `operator:<name>`) and the reason; accepted actions also write their usual
public audit entry with that actor. Public reads are cached for 15 s, so `/status` shows a pause within 15 s.
