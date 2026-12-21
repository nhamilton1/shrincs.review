# Launch checklist: the public flip (03 §5 phases 3 and 5b)

Run this after the first test deployment (`deploy-first-test.md`) has passed its smoke and phase-exit checks on
`https://staging.shrincs.review`. Do the steps in order. **OWNER** marks steps only the owner can do, by hand, in a
browser or on the admin machine. Don't hand them to an agent. Everything else is for the operator on the admin
machine, in an MFA-backed `aws sso login` session with no coding agent in that shell.

Variables used below: `$REPO=shrincsnet/shrincs.review`, `$ZONE_ID` (the existing `shrincs.review` hosted zone),
`cd infra/envs/prod`.

## A. Gates before the flip (all must be true)

1. [ ] The first-test runbook is complete, and `bun run smoke -- --base https://staging.shrincs.review` passes.
2. [ ] `bun run smoke -- phase-exit --phase 1 --base https://staging.shrincs.review` and `--phase 2` pass, and the manual evidence they list is saved under
   `infra/evidence/` in a PR: SSM works; the host role is denied `ec2:*`, `sqs:*` and `kms:*`; Litestream and the
   snapshot restore test; the proxy denies `example.com` from the API host. (The orchestrator-subnet test belongs to
   step 21, when the orchestrator is enabled.)
3. [ ] **OWNER → OPERATOR** The protocol document is signed and tagged with the custodial keys (ADR 0028). Only
   when the owner explicitly says "sign <version>", the operator runs on their own machine (not CI):
   `scripts/maintainer/sign-protocol-custodial.sh <version> --dry-run`, then without `--dry-run`. It fetches
   `/shrincs/protocol-signing/minisign-secret` and `/shrincs/protocol-signing/tag-ssh-secret` (SSM, us-east-1) into a
   tmpfs, runs `bun run sign-protocol <version> --key <tmpfs path>` with git set to SSH-sign the tag and verify it
   against `protocol/allowed_signers`, then shreds the files. Merge the `.minisig` PR it opens. Set
   `MINISIGN_PUBKEY=RWTmg4hI1YGU61INNVeTddrJw4xkY7NXezQqohluZhCKppkdgSXlOmbX` on the API host (or leave it unset;
   `config/project.json` has the same value). The script refuses a version whose text names another key; 0.3.0 names
   the custodial key `EB9481D5488883E6` since its amendment (ADR 0028), so it passes.
4. [ ] **OWNER** The GitHub Apps exist (`.github/apps/README.md`), their keys are imported into KMS
   (`infra/docs/runbooks/key-rotation.md`), and the downloaded key files are deleted.
5. [ ] **OWNER** `main` exists and is the default branch (`docs/runbooks/creating-main.md` sections A and B are done). Rulesets go on only after that: Ruleset M targets the default branch, so applied while the default is still `build/2026-12-10` it would lock the build branch. Org settings and rulesets M, B1, B2 and T1 (two tag rulesets: `T1-protected-tags-protocol`, `T1-protected-tags-site-current`) are applied (`infra/modules/github/README.md`). Merge queue
   is on, required check `shrincs-gate` is pinned to `shrincs-review-bot`, and GitHub Actions is "require SHA pinning".
6. [ ] At least 200 seed slots are open: `curl -s https://staging.shrincs.review/api/v1/tasks | jq '[.tasks[].slots]|add'`.
7. [ ] The REQ-1323 dirty-side similarity audit of `protocol.txt`, the templates and the site copy has passed
   (an owner-run check outside this repo; record the result in the PR).
8. [ ] Full-history secret scan is clean: `gitleaks git --log-opts="--all" .` on a fresh mirror clone
   (`git clone --mirror`).
9. [ ] Budgets (owner decision 2026-12-10): the account budget is $3,000/month with email alerts at $500, $1,000,
   $2,000 and $3,000 to `ops+alerts@shrincs.review`, **alerts only** (no budget actions), confirmed by email. The
   runner hard ceiling `budget_hard_ceiling_usd` is $3,000. The Bedrock budget is the root variable
   `llm_monthly_cap_usd`, and the same cap is set in the orchestrator configuration and at the provider. **The website
   never goes down for budget reasons:** only CI/runner work (runner fleet, orchestrator) may stall at a ceiling.
   Check: `aws budgets describe-budget-actions-for-account --account-id 097610387654` lists only the runner-fleet
   action (if `enable_runner_fleet`), and none of its targets touches CloudFront, S3 site/artifacts, the API host,
   Route 53 or the webhook path.

## B. DNS and edge (phase 3)

10. [ ] Copy `launch.tfvars.example` to `launch.tfvars` and carry over the operator values from `staging.tfvars`.
    It sets `launch = true` and `site_hostnames = ["shrincs.review", "staging.shrincs.review"]`, with the apex first
    (the canonical origin). With `launch = true` the module adds `www` itself and redirects it to the apex.
11. [ ] `tofu plan -var-file=launch.tfvars -out launch.plan`. Review the plan:
    - The ACM certificate is replaced create-before-destroy and covers apex, `www`, `staging` and `artifacts`.
    - Records **added**: apex A/AAAA aliases, `www` CNAME to the distribution (UPSERT over the Squarespace CNAME), apex CAA (`0 issue "amazon.com"`, `0 issuewild ";"`,
      `0 iodef "mailto:ops+caa@shrincs.review"`), `_dmarc` TXT
      `v=DMARC1; p=reject; adkim=s; rua=mailto:ops+dmarc@shrincs.review;` (ADR 5081; DMARC passes on the aligned
      SES Easy DKIM signature of the mail forwarder). **No MX record** appears in the plan: the apex MX
      `10 inbound-smtp.us-east-1.amazonaws.com` (Amazon SES inbound, operator-created) and the SES DKIM CNAMEs are
      left alone. Stop if the plan touches any `MX` record or a `._domainkey` name.
    - Before planning, list what is at the apex today:
      `aws route53 list-resource-record-sets --hosted-zone-id Z05318173R0IA1CU2LA1P --query "ResourceRecordSets[?Name=='shrincs.review.']"`.
      The apply overwrites an existing apex CAA (`allow_overwrite`); it never touches the apex MX. Save the current
      CAA and MX values in the infra PR, so the rollback (step 15) can restore the CAA and you can confirm the MX is
      unchanged afterwards.
    - `_dmarc` is created **without** overwrite. If `dig +short TXT _dmarc.shrincs.review` already returns a record
      (for example one added during the SES setup), the apply fails on it: compare it with the value above, and either
      delete it by hand (saved in the PR) or `tofu import` it, before planning.
    - The apex TXT `v=spf1 -all` stays. Nothing else in the zone changes, and `dev` is not recreated.
    - The CloudFront aliases are updated, and the `www` → apex redirect function is attached.
12. [ ] **OWNER** approves the plan in the infra PR. Then `tofu apply launch.plan`.
12a. [ ] Point the API host at the new canonical origin in place. Its `user_data` changes are ignored after the
    first boot, so no replacement is needed. Through SSM, set `SITE_ORIGIN=https://shrincs.review` and
    `API_BASE=https://shrincs.review/api/v1` in `/etc/shrincs/api.env`, then run `systemctl restart shrincs-api`:
    ```sh
    aws ssm send-command --instance-ids "$(tofu output -raw api_host_instance_id)" --document-name AWS-RunShellScript \
      --parameters 'commands=["sed -i -e s#^SITE_ORIGIN=.*#SITE_ORIGIN=https://shrincs.review# -e s#^API_BASE=.*#API_BASE=https://shrincs.review/api/v1# /etc/shrincs/api.env","systemctl restart shrincs-api","curl -fsS localhost:8080/healthz"]'
    ```
    A later host replacement renders the same values from `launch.tfvars`, and restores the database from the
    Litestream replica automatically (`infra/docs/runbooks/restore.md`).
12b. [ ] **OWNER** On the `shrincs-review-login` App, add `https://shrincs.review/auth/github/callback` to the
    callback URLs. Keep the staging callback until staging is retired.
13. [ ] Verify against `1.1.1.1`, `8.8.8.8`, `9.9.9.9` and `169.254.169.253`:
    `for r in 1.1.1.1 8.8.8.8 9.9.9.9; do dig +short shrincs.review @$r; dig +short CAA shrincs.review @$r; done`
    from the admin machine, and the same loop with `169.254.169.253` (the VPC resolver) from inside an SSM session on
    the API host or the admin box,
    then `curl -sI https://shrincs.review/healthz` and `curl -sI https://www.shrincs.review/` (expect a 301 to the apex).
    Check that inbound mail still works: `dig +short MX shrincs.review @1.1.1.1` is
    `10 inbound-smtp.us-east-1.amazonaws.com.`, and a test message to `ops+alerts@shrincs.review` arrives (and is
    forwarded, `infra/docs/runbooks/mail.md`).
14. [ ] Rebuild the site with `SITE_ORIGIN=https://shrincs.review`: set the repository variables `SITE_ORIGIN` and
    `API_SNAPSHOT_URL=https://shrincs.review/api/v1/snapshot` (exactly that: a build fails at once on any URL that
    does not end in `/api/v1/snapshot`; `SITE_ALLOW_EMPTY_SNAPSHOT` must stay unset) and publish a new build: run the `site` workflow (`workflow_dispatch` on `main`) or merge a new commit. Re-running
    an old run reuses its old variables. The deployer accepts the same SHA when the digest changes. Check the
    deployer log for `site-deployer.deployed`, and that pages carry `https://shrincs.review` canonical links.
    Verify `GET /api/v1/board` serves `shrincs-board/1` and `GET /api/v1/leaderboards` (plus `GET /api/v1/leaderboards/overall/all`) serves `shrincs-leaderboards/1`. After both `webhook-ingest` and `site-deployer` accept
    scheduled runs, set `SITE_SCHEDULE_ENABLED=true`. Verify a scheduled publication advances `data-snapshot-time`
    on `/board/` and `/leaderboards/` without a new commit. Enable Actions failure notifications and check
    `site freshness`. Disable the schedule flag before rolling back to a verifier without schedule support.
15. [ ] Rollback (only if needed): `infra/docs/runbooks/cutover.md` step 6 (three Squarespace records, never `dev`).
    Restore the apex CAA saved in step 11 (the MX was never changed). Then undo 12a (set `SITE_ORIGIN` and `API_BASE` back to the staging origin in `/etc/shrincs/api.env` over SSM and
    restart `shrincs-api`) and 14 (set the `SITE_ORIGIN` and `API_SNAPSHOT_URL` variables back and republish).
16. [ ] `bun run smoke -- --base https://shrincs.review`.

## C. Public flip (phase 5b)

17. [ ] **OWNER** Org Actions setting: "Require approval for all external contributors" for the launch window.
18. [ ] **OWNER** Make `$REPO` public (Settings → General → Danger zone). Then confirm that Secret Scanning, Push
    Protection and Private Vulnerability Reporting are on.
19. [ ] Retire the pre-launch read paths: set `enable_prelaunch_brokers = false` (this deletes `broker-webhost` and
    `broker-deployer`), plan, review and apply. Schedule a short maintenance window: if the plan replaces the egress
    proxy (its allow-list is in `user_data`), plan for an outage of **up to 20 minutes** (see
    [Egress proxy replacement window](deploy-first-test.md#egress-proxy-replacement-window)): the production
    replacement on 2026-12-10 took ~17 minutes, mostly apt from `ports.ubuntu.com`. During it the API host has no
    egress (GitHub, Secrets Manager; Litestream to S3 still works through the gateway endpoint), and **the private
    hosts drop off SSM** because their agents reach SSM through the proxy, so you cannot open a session on them
    until squid is up. Watch the new proxy from the EC2 serial console or `aws ec2 get-console-output` instead.
    The deployer then reads the public release without a token.
20. [ ] Verify the join flow end to end from a clean machine: copy the join line from `https://shrincs.review/`, sign
    in with the device flow, lease a newcomer task, and release it.
21. [ ] Turn on the orchestrator in dry-run mode only (`enable_orchestrator = true`, `ORCHESTRATOR_DRY_RUN=true`), and
    review a week of dry-run passes before you turn off dry-run (phase 5 exit criteria).
22. [ ] Turn on the runner fleet only after the phase 4 isolation suite passes (`infra/tests/isolation`) on a baked
    runner AMI (`enable_runner_fleet = true`). Follow [runner-fleet.md](runner-fleet.md): bake, apply in
    `runner_fleet_mode = "quarantine"`, run `infra/tests/phase4/run-phase4.sh all` until it prints `PHASE4 GO`, then
    switch to `runner_fleet_mode = "live"`.

## D. After launch (owner)

23. [ ] **OWNER** At Squarespace: registrar lock and hardware 2FA, confirm auto-renew, keep the registration, cancel the
    website plan.
24. [ ] **OWNER** Delete `dev.shrincs.review`, and remove 80/443 from `launch-wizard-1`. Delete the DNS record before
    you release its IP.
25. [ ] **OWNER** Remove the personal `gh` token from the admin box. Give the owner's agents a fine-grained token
    limited to `$REPO`.
26. [ ] Replace `@Rob1Ham` in CODEOWNERS with `@shrincsnet/maintainers` once that team exists (ADR 0010).
27. [ ] Phase 6: downsize or schedule the admin box, enable DNSSEC with the runbook, and rehearse key rotation.
