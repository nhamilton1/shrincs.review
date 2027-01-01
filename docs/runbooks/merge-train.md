# Runbook: merge train go-live (ADR 5098)

For the owner. The merge train merges record-only PRs in batches from its own host: one `--no-ff` merge commit per PR,
pushed to `main` once per batch, so every PR closes as merged. GitHub's merge queue keeps platform and code PRs.
Each step names where it runs. **No coding agent in the admin-box shell, and the train App's private key never
leaves `/dev/shm` on the admin box except into KMS.**

| Step | Where | Who | Changes production? |
|---|---|---|---|
| A. Register the App | workstation, browser, admin box | owner | no (the App can't push without the bypass) |
| B. Review and merge the code | GitHub | maintainers | no (the switch is off) |
| C. Release, apply, key import | admin box | owner | yes: proxy rebuild, new host in dry-run |
| D. Check the host | SSM, browser | owner | no |
| E. Prove the bypass push | scratch repo, admin box | owner | no |
| F. Cutover | admin box, GitHub | owner | yes |

## Host prerequisites

- **Git >= 2.38** is required on the merge-train host because batch construction uses
  `git merge-tree --write-tree --no-messages` (introduced in Git 2.38). At startup, `shrincs-merge-train` runs
  `git --version` and fails fast with `train.startup-failed` (`TrainGit.VersionError`) naming the detected version
  and minimum required version (`2.38`) if an older Git binary is installed.

## First run with the queue App (owner decision 2026-12-14)

For the first run the train may use the existing **`shrincs-review-queue`** App instead of registering
`shrincs-review-train`: set `merge_train_app = "queue"` and skip step A. Its key is already in KMS (`queue-1`) and it is
already a bypass actor on `M-main`. Checked on 2026-12-14 with a token from `broker-merge`: contents and pull requests
write; GraphQL and REST read check runs and the merge-queue depth; GraphQL does **not** show which App posted
`shrincs-gate` (so the train confirms each gate over REST before batching); and the App's GraphQL budget was 76% spent
by the merge-queue Lambda. The train therefore holds below `MIN_GRAPHQL_REMAINING` (default 3,000 points) and caps
itself at `MAX_PER_HOUR` (default 1,200). broker-train's scope stays within the App: contents and pull requests read in
dry-run, write in live. Step E cannot run with this App (its broker mints for `shrincs.review` only): the first live
cycle with `MAX_BATCH=1` is the bypass test instead (step F). Move to `merge_train_app = "train"` once proven.

## A. Register the App (skip with merge_train_app = "queue")

Follow `.github/apps/README.md` with `.github/apps/shrincs-review-train.json` (replace `SITE_HOST`). Exchange the code
on the admin box into `/dev/shm/app-train.json` and extract `/dev/shm/train.pem` (mode 0600). Install the App on
`shrincsnet/shrincs.review` only, webhook off. Read the IDs (not secret):

```sh
gh api orgs/shrincsnet/installations \
  --jq '.installations[] | select(.app_slug=="shrincs-review-train") | {app_id, installation_id: .id, permissions}'
```

## B. Review and merge

The PR changes nothing live while `enable_merge_train = false`, except `webhook-ingest` gaining
`TRAIN_QUEUE_URL = "disabled"` (which routes exactly as before) and the `ci.yml` `push-scope` job. Merge it through the
merge queue like any platform PR.

## C. Release, apply, key import (admin box)

1. Build at the merged commit and upload the release:

   ```sh
   cd /path/to/shrincs.review && git pull && bun install --frozen-lockfile
   bun run package                                   # Lambda zips (webhook-ingest, hygiene, merge-queue changed)
   bun run package -- --train-only                   # dist/merge-train/merge-train-<v>.tar.gz
   jq -r '.version, .sha256' dist/merge-train/manifest.json
   V=$(jq -r .version dist/merge-train/manifest.json)
   ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
   aws s3 cp dist/merge-train/merge-train-$V.tar.gz s3://shrincs-review-artifacts-$ACCOUNT/releases/merge-train/$V.tar.gz
   ```

2. Add to your tfvars (`staging.tfvars` or the production file):

   ```hcl
   enable_merge_train          = true
   merge_train_mode            = "dry-run"
   merge_train_app             = "queue"                      # first run; "train" with the two lines below
   # train_app_id              = "<app_id from A>"
   # train_installation_id     = "<installation_id from A>"
   merge_train_release_version = "<v>"
   merge_train_release_sha256  = "<sha256 from manifest.json>"
   ```

3. Plan and apply in a quiet period. Expect in the plan: the egress proxy **replaced** (its user data gains the train
   source: a short egress outage for the private hosts), `module.merge_train[0]` (host, queues, table, alarms, role),
   `broker-train`, the KMS key `train-1` and its alias, the hygiene permission `merge-train-verdict`, and new zips and
   env for `webhook-ingest`, `hygiene` and `merge-queue`. Nothing else should change.

   ```sh
   tofu -chdir=infra/envs/prod plan -var-file=<file>.tfvars -out train.plan
   tofu -chdir=infra/envs/prod apply train.plan
   ```

4. (`merge_train_app = "train"` only) Import the App key into KMS (`infra/docs/runbooks/key-rotation.md`, the asymmetric procedure used for `queue-1`):

   ```sh
   umask 077; cd /dev/shm
   KEY=$(aws kms describe-key --key-id alias/shrincs-review-train-app --query KeyMetadata.KeyId --output text)
   aws kms get-parameters-for-import --key-id $KEY --wrapping-algorithm RSA_AES_KEY_WRAP_SHA_256 \
     --wrapping-key-spec RSA_4096 > params.json
   jq -r .PublicKey params.json | base64 -d > wrap.der
   jq -r .ImportToken params.json | base64 -d > token.bin
   openssl pkcs8 -topk8 -nocrypt -in train.pem -outform DER -out key.der
   openssl rand -out aes.bin 32
   openssl enc -id-aes256-wrap-pad -iv A65959A6 -K "$(xxd -p -c 64 aes.bin)" -in key.der -out key.wrapped
   openssl pkeyutl -encrypt -pubin -inkey wrap.der -keyform DER -in aes.bin -out aes.wrapped \
     -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256
   cat aes.wrapped key.wrapped > material.bin
   aws kms import-key-material --key-id $KEY --encrypted-key-material fileb://material.bin \
     --import-token fileb://token.bin --expiration-model KEY_MATERIAL_DOES_NOT_EXPIRE
   # The public keys must match before anything is shredded.
   aws kms get-public-key --key-id $KEY --query PublicKey --output text | base64 -d | openssl pkey -pubin -inform DER -outform PEM > kms.pub
   openssl pkey -in train.pem -pubout > app.pub
   cmp kms.pub app.pub && echo KEY-MATCHES
   ```

   Keep `train.pem` until step E is done (it signs the scratch-repo token there); then
   `shred -u /dev/shm/*` and delete the conversion file on the workstation if one was saved.

5. Check that the broker mints a read-only token (dry-run scope):

   ```sh
   aws lambda invoke --function-name shrincs-review-broker-train --payload '{"action":"token"}' \
     --cli-binary-format raw-in-base64-out /dev/stdout | jq '{expires_at, permissions}'
   ```

   Expect `contents` and `pull_requests` `read` (plus `checks` and `merge_queues` `read` with the train App). The token itself goes to stdout: run
   it with `| jq` as above so it is not printed.

## D. Check the host (dry-run)

```sh
I=$(tofu -chdir=infra/envs/prod output -raw merge_train_instance_id)
aws ssm start-session --target $I
sudo systemctl status shrincs-merge-train shrincs-train-checker shrincs-train-firewall
git --version # must be >= 2.38 for git merge-tree --write-tree --no-messages
journalctl -u shrincs-merge-train -n 50 -o cat | jq -c 'select(.msg=="train.cycle")'
sudo nft list table inet shrincs_train
sudo -u shrincs-validate curl -m 3 https://github.com/ ; echo "exit $? (must fail)"
```

And the status API, from anywhere:

```sh
curl -s https://staging.shrincs.review/data/api/merge-train/status.json | jq
curl -s https://staging.shrincs.review/data/api/merge-train/batches.json | jq '.batches[0]'
```

GitHub's queue is rarely empty before the hand-over, so for this check let the dry run build batches anyway: over
SSM add `IGNORE_HOLD_IN_DRY_RUN=true` to `/etc/shrincs/train.env` and `sudo systemctl restart shrincs-merge-train`
(it is ignored in live mode; remove it afterwards). Other settings there: `MAX_BATCH` (100), `MAX_PER_HOUR` (1200),
`MIN_GRAPHQL_REMAINING` (3000).

A few cycles are enough: `would-merge` batches of up to 100 with `verdict: "passed"`, checks passing, and the timings.
Since 2026-12-15 (owner decision) the train pushes while GitHub's queue has entries: each push restarts the merge
groups GitHub is checking, so it yields (`held: github-queue-entry-waiting-<n>-min`) once the entry at the head of
that queue has waited `QUEUE_STARVE_MINUTES` (default 20), until it is gone. `HOLD_FOR_GITHUB_QUEUE=true` in
`/etc/shrincs/train.env` restores the old rule (hold whenever the queue has entries). The first
cycle scans every open PR (about 6 minutes for 2,700); later ones read only what changed.

## E. Prove the bypass push (scratch repo; train App only)

The one thing not yet tested: an App token pushing merge commits to a branch protected by a copy of Ruleset M,
through the App's bypass, and the PRs closing as merged.

On the workstation, as an org owner:

```sh
R=shrincsnet/merge-train-bypass-test
gh repo create $R --public --add-readme --description "Merge-train bypass test (ADR 5098); delete after"
APP_ID=<train app_id>
gh api repos/shrincsnet/shrincs.review/rulesets/29226332 \
  | jq --argjson app "$APP_ID" '{name: "M-main-copy", target, enforcement, conditions, rules,
       bypass_actors: [{actor_id: $app, actor_type: "Integration", bypass_mode: "always"}]}' \
  | gh api -X POST repos/$R/rulesets --input -
# Add the scratch repo to the train App's installation: org Settings → GitHub Apps → shrincs-review-train → Configure.
git clone https://github.com/$R && cd merge-train-bypass-test
for n in 1 2 3; do
  git checkout -q -b rec-$n origin/main
  mkdir -p reviews && printf 'scratch %s\n' $n > reviews/REV-00000$n.md
  git add -A && git commit -qm "REV-00000$n scratch" && git push -q origin rec-$n
  gh pr create -R $R -B main -H rec-$n -t "REV-00000$n scratch" -b test
done
```

On the admin box (needs `/dev/shm/train.pem`; prints no token):

```sh
set -eu; umask 077
APP_ID=<train app_id>; INST=<installation_id>; R=shrincsnet/merge-train-bypass-test
b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
now=$(date +%s)
JWT="$(printf '{"alg":"RS256","typ":"JWT"}' | b64url).$(printf '{"iat":%d,"exp":%d,"iss":"%s"}' $((now-60)) $((now+540)) $APP_ID | b64url)"
JWT="$JWT.$(printf '%s' "$JWT" | openssl dgst -sha256 -sign /dev/shm/train.pem | b64url)"
TOKEN=$(curl -fsS -X POST -H "Authorization: Bearer $JWT" -H 'Accept: application/vnd.github+json' \
  https://api.github.com/app/installations/$INST/access_tokens \
  -d '{"repositories":["merge-train-bypass-test"],"permissions":{"contents":"write","pull_requests":"write"}}' | jq -r .token)
W=$(mktemp -d /dev/shm/bypass.XXXX); git init -q --bare $W
H="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$TOKEN" | base64 -w0)"
git -C $W -c http.extraheader="$H" fetch -q https://github.com/$R '+refs/heads/main:refs/heads/main' '+refs/pull/*/head:refs/pull/*/head'
tip=$(git -C $W rev-parse main)
for n in 1 2 3; do
  head=$(git -C $W rev-parse refs/pull/$n/head)
  tree=$(git -C $W merge-tree --write-tree "$tip" "$head")
  tip=$(GIT_AUTHOR_NAME=train GIT_AUTHOR_EMAIL=train@invalid GIT_COMMITTER_NAME=train GIT_COMMITTER_EMAIL=train@invalid \
    git -C $W commit-tree "$tree" -p "$tip" -p "$head" -m "REV-00000$n scratch (#$n)")
done
git -C $W -c http.extraheader="$H" push https://github.com/$R "$tip:refs/heads/main"
rm -rf $W
for n in 1 2 3; do gh api repos/$R/pulls/$n --jq '"#\(.number) merged=\(.merged) by=\(.merged_by.login)"'; done
```

Pass: the push is accepted and all three PRs say `merged=true by=shrincs-review-train[bot]`. If the push is refused
(`GH013` or "Base branch requires merge queue"), stop: the bypass does not cover direct pushes under this ruleset, and
ADR 5098 needs another merge path before cutover. Afterwards: `gh repo delete $R --yes` (needs the `delete_repo`
scope) and `shred -u /dev/shm/*`.

## F. Cutover (only on the owner's word)

1. GitHub queue quiet enough to watch: `scripts/maintainer/queue-health.sh`.
2. Apply `merge_train_mode = "live"` (broker-train gets contents and pull_requests write), then over SSM:
   `sudo sed -i -e 's/^TRAIN_MODE=dry-run$/TRAIN_MODE=live/' -e '/^IGNORE_HOLD_IN_DRY_RUN=/d' /etc/shrincs/train.env`,
   add `MAX_BATCH=1`, and `sudo systemctl restart shrincs-merge-train`.
3. Ruleset `M-main`: with the train App, add **`shrincs-review-train`** as a bypass actor, **Always**. With the queue
   App nothing changes: it is already one.
4. **Canary: one PR.** The train holds while GitHub's queue has entries, so the first push happens once the queue is
   empty (the next step empties it of record PRs). Watch `batches.json` for one batch with `pushed.dry_run = false`
   and that PR closing as merged by the App. If the push is refused (`GH013`, "Base branch requires merge queue"),
   nothing moved: stop, set `TRAIN_MODE=dry-run`, and see ADR 5098. If it worked, remove `MAX_BATCH` and restart.
5. Apply `merge_train_handoff = true`: the merge-queue Lambda stops enqueuing record PRs. `DIRECT_MERGE_RECORDS`
   stays `"false"`. Record PRs already queued drain through GitHub; the train holds until the queue is empty.
6. Watch `status.json` and `batches.json`: batches with `pushed.dry_run = false`, PRs closing as merged, the
   `push-scope` job skipping `check` and `infra` on the train's pushes.

**Kill switch**, fastest first: `sudo systemctl stop shrincs-merge-train` over SSM; set `TRAIN_MODE=dry-run` and
restart; apply `merge_train_handoff = false` (record PRs go back to GitHub's queue); remove the bypass actor from
`M-main`.

## The no-push alarm

`shrincs-review-merge-train-no-push` (`infra/modules/merge-train/push-alarm.tf`) mails the alerts address when the
train has pushed nothing for 45 minutes: no `train.cycle` line with `pushed` above 0 in nine five-minute windows in a
row. A silent log group counts as no push and alarms somewhat later, because CloudWatch first reads its older
datapoints. It mails once and stays in ALARM until the next push. In the 48 hours to 2026-12-28 18:40Z it would have
fired five times, on gaps of 51 to 141 minutes, and perhaps for a minute or two on two gaps of just over 45 minutes:
each time the cycles kept failing or the train was yielding to GitHub's queue, never because nothing was waiting.

Read the status document first:

```sh
curl -s https://shrincs.review/data/api/merge-train/status.json | jq '{mode, release, eligible, skipped, last_cycle, heartbeat_at, last_failure}'
```

- `heartbeat_at` is old: the daemon or the host is down. `systemctl status shrincs-merge-train` over SSM.
- `last_failure` is recent: cycles are failing. The causes are the `train.cycle-failed` lines (field `cause`) in the
  log group `/shrincs-review/merge-train`: `git fetch` killed at its limit, HTTP 502, GraphQL errors.
- `last_cycle.base_failure` is set: `main` itself fails the checks, so nothing can merge. It names the failing file. Fix it
  on `main`; until then the train only rechecks the bare base.
- `last_cycle.checks_timed_out` is set (`validate: step timed out after 1500 s`): a check step hit its time limit. See
  [A check timed out](#a-check-timed-out).
- `release` is behind `main`: a fix merged to `main` is not running yet. See [Release lag](#release-lag).
- `last_cycle.held` is set: the train is yielding to GitHub's merge queue, or its GraphQL budget is low.
- `eligible` is 0 while record PRs are open: nothing reaches the train. `skipped` says why (`gate-missing`,
  `record-pr-missing`); then look at the gate (`shrincs-review-hygiene-timeouts`, the hygiene error alarms) and at
  `record-pr`.
- `eligible` is 0 and no record PR is open: a lull. The alarm returns to OK with the next push.

### A check timed out

A timeout says nothing about the tree, so the train blames, drops and bisects nothing, and never treats `main` as
broken. If a step failed for real in the same run, that failure is used instead. A timeout ends the cycle. If the bare
base timed out, the next cycle checks it alone first (no batch, no verdicts): a pass builds and pushes in that same
cycle, another timeout waits for the next cycle, and only a real failure sets `base_failure`. If a batch timed out, the
next cycle takes at most half as many PRs, halving again on each further timeout, back to full size after the first
batch that passes; the log line's `scope` (`base`, `batch`, `solo`) says which. Before 2027-01-01 a timeout was latched like a broken base; because `main` only moves through the
train's own pushes, nothing merged for 12 hours (`base_failure: validate: step timed out` every ~10.5 minutes, with
`stalled: false` throughout, since a cycle then only counted as stalled after 30 minutes).

The `train.checks-timed-out` lines in `/shrincs-review/merge-train` carry the `scope`, the step, its `ms` and the last
4 KiB of its output. A timeout now and then on a cold validate cache (after a deploy that changes `checker/src`, or a new host)
clears by itself: the cache keeps what each run finished. Timeouts cycle after cycle mean the checks no longer fit
`DEFAULT_STEP_TIMEOUT_MS` on this host: on 2027-01-01 a cold full validate of ~380k records took 13.4 minutes, against
about 2 minutes on 2026-12-25. That is one 25-minute budget for `validate` and `seed-baseline` together
(`infra/train/src/checks.ts`), so the checker always answers before the daemon gives up on it after
`DEFAULT_CHECKER_TIMEOUT_MS` (30 minutes, `infra/train/src/host.ts`). Two processes own the overrides:

- `CHECK_STEP_TIMEOUT_MS` (the budget) is read by the checker, `shrincs-train-checker.service`. That unit has no
  `EnvironmentFile`, and `install.sh` rewrites it on every install, so set it in a drop-in,
  `/etc/systemd/system/shrincs-train-checker.service.d/timeout.conf` (`[Service]` /
  `Environment=CHECK_STEP_TIMEOUT_MS=...`), then `systemctl daemon-reload` and restart the checker.
- `CHECKER_TIMEOUT_MS` is read by the daemon from `/etc/shrincs/train.env`; restart `shrincs-merge-train` after.

Keep the budget at least a few minutes under `CHECKER_TIMEOUT_MS`, or a slow run surfaces as an opaque
`checker: timeout` cycle failure instead of `checks_timed_out`. A full 1,000-PR cycle whose check runs near the full
budget can pass the 60-minute `stalled` mark (`STATUS_STALLED_AFTER_MS`), so `stalled: true` then is expected.

### Release lag

A fix merged to `main` does nothing until its release is built and installed (`infra/train-host/README.md`). On
2027-01-01 the timeout fix was merged at 04:21Z and installed at 13:18Z. `status.json` `release` gives the installed `version` and `commit`
(release.json's `git_commit`), as do the `train.start` log line's `release_version` and `release_commit`; compare the
commit with `main`. `release: null`, or `train.start` without those fields, means `RELEASE_FILE` is unset or its
release.json is missing or malformed: the daemon runs anyway. After an install, the
first cycle scans every open PR before building a batch (~23 minutes for ~6,800 PRs on 2027-01-01, with a few
`train.rate-limited` 60 s waits), so expect no push for half an hour or more.

If `main` is moving and the alarm stays in ALARM, the daemon is not shipping its log
(`train.cloudwatch-logs-failed` in `journalctl -u shrincs-merge-train`), the filter no longer matches the line, or
the cycles push and then fail in the steps after `git push`: such a cycle ends as `train.cycle-failed` with no
`train.cycle` line, so its push is not counted.

The alarm counts what the daemon logs as pushed. With the kill switch `TRAIN_MODE=dry-run` set on the host, the daemon
still logs `pushed` above 0 for the batches it would have merged, so the alarm stays OK although nothing is pushed.
`mode` in the status document says which of the two it is. The alarm itself exists only while the module's `mode` is
`live`. Stopping the service silences the log, so the alarm mails once and stays in ALARM until the train pushes
again. The same can follow `merge_train_handoff = false` while `mode` stays `live`: GitHub's queue then merges the
record PRs, and the train may push little or nothing.
