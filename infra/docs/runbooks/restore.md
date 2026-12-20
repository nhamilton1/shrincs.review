# Runbook: restore (03 §2.3 A "If compromised", §2.3 G, REQ-614, REQ-1309)

**API host rebuild** (after a compromise, a lost host, or a deliberate replacement):
1. After a compromise, publish a short public incident note (C5).
2. **Before replacing after a suspected host compromise**, isolate the mutable Litestream WAL prefix so the new host's
   automatic first-boot restore cannot load attacker-modified WAL generations (the API host role holds
   `s3:PutObject`/`DeleteObject` on `backups/web-wal/*`): move or clear `s3://<backups>/backups/web-wal/` from the
   admin box (or boot with `SHRINCS_SKIP_RESTORE=1`), then replace the instance:
   `tofu apply -var-file=<env>.tfvars -replace=module.web_host.aws_instance.api`. The host is private and has no public
   IP. CloudFront reaches it through the VPC origin, which points at the new instance after the apply.
3. **Automatic restore (non-compromise loss/replacement).** On the new host, `host/install.sh` finds no database at
   `DB_PATH` and runs `litestream restore -if-db-not-exists -if-replica-exists` from `s3://<backups>/backups/web-wal/`
   before the API starts. If the restore fails, the install stops: the API never starts on an empty database while a
   replica exists. Check in the SSM session with `journalctl -u cloud-final | grep -i restore`.
4. **If the WAL replica may have been tampered with** (host compromise), restore from a Governance-locked snapshot
   taken **before** the compromise window, running decompression and SQLite inspection unprivileged as `shrincs`
   (never parse an untrusted snapshot as `root`):
   ```sh
   aws s3 ls s3://<backups>/backups/web-snapshots/ --recursive | tail -10
   # on the host, with shrincs-api and litestream stopped:
   # fetch the pre-compromise snapshot into /var/lib/shrincs/tmp/restore.sqlite.zst owned by shrincs:shrincs (0600), then:
   runuser -u shrincs -g shrincs -- zstd -d /var/lib/shrincs/tmp/restore.sqlite.zst -o /var/lib/shrincs/api.sqlite
   runuser -u shrincs -g shrincs -- sqlite3 /var/lib/shrincs/api.sqlite 'PRAGMA integrity_check;'
   chmod 0600 /var/lib/shrincs/api.sqlite && systemctl start litestream shrincs-api
   ```
   The host has no AWS CLI. Run the copy from the admin machine to a presigned URL, or use
   `/opt/shrincs/current/bin/bun /opt/shrincs/current/app/hostctl.js` (see `infra/host/README.md`).
5. If the database is lost entirely, rebuild it from the repo plus the audit-log export under `data/api/*`
   (REQ-614). Live auth tokens can't be recovered, so users sign in again.
6. After a compromise, rotate **every** secret the API host role can read (`OwnSecrets` in `modules/web-host/main.tf`):
   the sign-in App client secret (`api-host/github-client-secret`), `api-host/address-hash-key`,
   `api-host/bot-request-key`, and **all three** internal HMAC keys (`internal-hmac`, `internal-hmac-llm`, and
   `internal-hmac-mirror`, which also require warm Lambdas to pick up the rotated values). See `key-rotation.md`.
   No TLS keys live on the host: viewer TLS ends at CloudFront with ACM.
7. Exit test (phase 1): show that a replacement restores the data. Create a lease on staging, replace the host,
   and check that the lease is still there.

**EBS restore.** DLM keeps 7 daily snapshots tagged `shrincs:backup=daily`. Create a volume from one and swap it in.

**Git and Discussions.** GitHub is the record. The nightly mirror and GraphQL sync (`broker-backup`) are disabled
for now (ADR 0009). After the public flip, `git clone --mirror` needs no token.

**CloudTrail** is kept for 90 days under COMPLIANCE lock and can't be erased from inside the account. The
organization trail in `884773773973` is the second copy.
