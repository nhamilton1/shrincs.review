# BUILD-LOG — durable memory for the session

Read this first after a restart, then PLAN.md, `git status`, `git worktree list`, `git tag -l 'ckpt-*'`.

## Rules recap (from kickoff)
- Integrate on `build/2026-12-10`; advance only when `scripts/checkpoint-verify.sh <commit>` passes in a fresh clone; tag `ckpt-N`.
- Commits: `git commit -s` + trailers `Agent: claude-code/claude-opus-5-5` and `Task: none`. Never rewrite the branch or tags. No `.github/workflows/` on the build branch (drafts on local branch `local/workflow-drafts`).
- Ambiguities → ADR in `docs/adr/NNNN-*.md`, `Status: PROPOSED`.
- Link-and-pin only for SHRINCS upstream material; mark unverifiable values `unverified`.

## Status

| Time (UTC) | Event |
|---|---|
| 08:55 | Session start. Spec read in full (01, 02, 03). |
| 09:03 | WP0 skeleton done: workspace, policy/*.yaml, checker contracts (model, loader, snapshot, derive signatures, envelope, render), check scripts. Suite green. ADRs 0001–0005. |
| 09:06 | **ckpt-1** = c5b6169 (skeleton, verified in fresh clone). |
| 09:10 | Launched 4 worktree agents: WP1 checker (ADRs 1001+), WP2 site (2001+), WP3 content/protocol (3001+), WP4 task API (4001+). Time boxes ~110–130 min. |

| 10:33 | WP3 content merged (115 tasks / 233 slots, 29 pins, 96 nodes, protocol v0.1.0 sha256 4a3228…8676; ADRs 3001–3005). |
| 10:34 | WP2 site merged (349 pages from real content, 112 e2e pass; ADRs 2001–2003). webhook-ingest lambda + ADR 0007 in. |
| 10:36 | **ckpt-2** = 59116e7 (fresh-clone verified). Waiting on WP1 checker, WP4 api. |
| 10:40 | WP1 checker merged (125 tests; full outcome rule, links, lints, PR checks, points; ADRs 1001–1005). ADR 0008 supermajority rounding. Exact derived-state e2e added. **ckpt-3** = c326117. |
| 10:39 | axe WCAG 2.2 AA e2e scan (16 pages, 0 serious/critical). hygiene `shrincs-gate` decision core in infra/lambdas/hygiene (tests). Waiting on WP4 api (time box ~11:20). |
| 11:30 | WP4 api merged (ADRs 4001–4006). API lint delegated to checker `lintContent`; template paths fixed (`protocol/templates/<kind>.md`); `api/src/settle.ts` posts ledger points from derived outcomes after each import (idempotent; reversals via `reconcileLedger`); real-repo + settle tests. |
| 11:33 | WP5: `.github/` issue forms (appeal, conflict, bug; blank issues off), questions discussion form, PR template (fenced `key: value` record + agent declaration), CODEOWNERS = REQ-701 list; `scripts/test/github-hygiene.test.ts`. `kind:appeal`/`kind:conflict` added to policy/labels.yaml. a11y spec excluded from the no-JS project (axe needs scripts). **ckpt-4** = b6ed2cd. |
| 11:37 | **ckpt-5** = 3a17c63. Fixed settle reversals (now linked to the reversed row; a test fails on the old code). |
| 12:38 | WP6 infra OpenTofu skeleton merged (9 modules, bootstrap, envs/prod, runbooks, THREAT-MODEL, 48 static policy tests; HCL UNVERIFIED, tofu not installed). ADR 0009 records the places where 03 contradicts itself. |
| 11:36 | WP6: `infra/lambdas/hygiene/handler.ts` (ports for GitHub/Task API; check run, labels, close, intake; `parsePrForm`) + tests. Workflow drafts committed ONLY on local branch `local/workflow-drafts` (worktree /tmp/wf-drafts; action SHAs are UNVERIFIED placeholders). `scripts/` now typechecked. OpenTofu skeleton agent launched in a worktree (infra/** except lambdas). |

## In progress
- Nothing. All worktree agents finished and merged.

## Next
- See the hand-off section at the end.

## Decisions (see docs/adr)
- 0001 repo slug is configuration (`config/project.json` + env).
- 0002 `node:sqlite` for API (Bun + Node/vitest).
- 0003 static site from repo + API snapshot.
- 0004 dependency majors per spec (TS 6, Astro 5, Tailwind 4).
- 0005 policy as YAML.
- 0006 owner identity (unverified); 0007 internal HMAC format; 0008 supermajority rounding to 2 decimals.

## Problems hit
- 09:12 Committed agent worktree dirs (`.claude/worktrees/*`) as gitlinks on the build branch and advanced it without a fresh-clone check. Fixed forward (f1ac164 removes them, `.claude/` ignored); f1ac164 then verified green in a fresh clone. No rewrite. **Process from now on:** work on local branch `integration`; advance `build/2026-12-10` only by `git merge --ff-only integration` after `scripts/checkpoint-verify.sh` passes.
- `astro` not on PATH inside nested `cd site &&` script → use `bun run --cwd site <script>`.

## Hand-off (session 1, 2026-12-10)

### What is built
All three priorities are done to the point they can be tested here. The last checkpoint is **`ckpt-6`**, the tag on the commit that adds this section.
- **Public website (priority 1):** `site/` (Astro 5 + Tailwind 4), static, built from repo content plus an API snapshot (ADR 0003).
  - Every MVP page in 01 §12 (349 pages from the real content).
  - Playwright e2e with JavaScript on and off.
  - Exact derived-state assertions and an axe WCAG 2.2 AA scan (16 pages).
- **Checker (shared rules):** `checker/` covers record schemas, typed links and acyclicity, pins, content, notification and quote lints, the §5.11 outcome rule, node status, points and ledger reconciliation, PR hygiene checks, and the `validate` CLI.
- **Content (WP3):**
  - The protocol document v0.1.0 (sha256 `4a3228…8676`) and 17 task templates.
  - 29 R0 pins (values that need upstream checking are marked `unverified`) and THIRD_PARTY.md (link-and-pin only).
  - Governance files, the root docs, 96 graph nodes and the 115-task / 233-slot seed pack.
- **Task API (priority 2):** `api/` (Hono 5 on Bun, `node:sqlite`).
  - Device-flow auth, tiers, leasing and the dispatcher.
  - Reserved IDs, the ledger with settlement from derived outcomes, and admin controls.
  - HMAC `/internal/*`, idempotency, rate limits, the hash-chained audit log, and snapshot/export.
  - Task import and review-slot synthesis.
- **Priority 3:**
  - `.github/`: CODEOWNERS (REQ-701), issue and discussion forms, PR template. Tested by `scripts/test/github-hygiene.test.ts`.
  - `infra/lambdas`: `webhook-ingest` and the `hygiene` handler with the `shrincs-gate` decision core.
  - `infra/` OpenTofu skeleton. The HCL has **not** been through `tofu validate`.
  - Workflow drafts **only** on local branch `local/workflow-drafts` (worktree `/tmp/wf-drafts`). Action pins are placeholder SHAs that must be replaced with reviewed ones.

### How to run
- `bun install --frozen-lockfile`, then `bun run check` runs everything in this order: lint, typecheck, validate, unit tests, build, e2e.
- `scripts/checkpoint-verify.sh <commit>` runs the same suite in a fresh clone.
- Site: `bun run build`. It reads `CONTENT_ROOT`, `API_SNAPSHOT`, `CONTENT_REPO`, `PLATFORM_REPO` and `SITE_ORIGIN`, and writes `site/dist`. The e2e build uses `scripts/e2e-build.sh`.
- API: `bun api/src/server.ts`. It needs `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `INTERNAL_HMAC_KEY`, `ADDRESS_HASH_KEY` and `BOT_REQUEST_KEY`. The tests drive it in-process through `app.request()`.
- Content check: `bun run validate`.

### What is next
1. Owner actions (out of scope for this session): create the org and Apps, fill in the CODEOWNERS team slug `@shrincs-review/maintainers`, set up DNS and AWS, sign the protocol document, and replace the workflow action SHAs before moving the drafts onto a real branch.
2. Run `tofu init/validate/plan` on the admin box. Check the provider versions and every `# UNVERIFIED` value. Settle the rows of ADR 0009.
3. Write the adapters that connect the lambdas to the outside world: GitHub REST for `GithubPort` and HMAC fetch for `TaskApiPort` in `infra/lambdas/hygiene/handler.ts`; S3 and SQS for webhook-ingest. Also the merge-queue, reconciler and dispatcher lambdas.
4. Check the `unverified` pin values in `baseline/R0` against the upstream sources.
5. LATER-phase items in the spec: `/learn` and the content-repo split (REQ-774).

### PROPOSED ADRs (all need owner review)
- **Lead:**
  - 0001 repo slug is configuration
  - 0002 `node:sqlite`
  - 0003 static site + snapshot
  - 0004 dependency majors
  - 0005 policy YAML
  - 0006 owner identity (unverified)
  - 0007 internal HMAC format
  - 0008 supermajority rounding
  - 0009 conflicts inside the infra spec
- **Checker:**
  - 1001 schemas where the spec is silent
  - 1002 outcome-rule readings
  - 1003 link-type groups
  - 1004 quotes and points arithmetic
  - 1005 PR hygiene details
- **Site:**
  - 2001 filters and paging without JavaScript
  - 2002 data joins and gaps
  - 2003 export format
- **Content:**
  - 3001 seed points and priority
  - 3002 IMP→PIN link
  - 3003 spec root nodes
  - 3004 prior-art CON nodes
  - 3005 pin conventions
- **API:**
  - 4001 error and HTTP mapping
  - 4002 HMAC signing string (same format as 0007)
  - 4003 idempotency and replay
  - 4004 tier inputs
  - 4005 dispatch details
  - 4006 audit replay payload

## Session 2 (2026-12-10, kickoff /work/kickoff/KICKOFF.md)

Goal: ready for first test deployment (staging only) and launch. Next checkpoint tag is `ckpt-7`.

| Time (UTC) | Event |
|---|---|
| 13:46 | Session 2 start. Read hand-off, 03 in full. Removed 5 merged session-1 worktrees. `local/workflow-drafts` kept (its worktree dir was gone). Suite green in 34 s. |
| 13:50 | Owner decisions 2–4 in code: `checker/src/internal-hmac.ts` is the one HMAC implementation (API middleware + webhook-ingest re-export; cross-check test `infra/lambdas/test/internal-hmac-crosscheck.test.ts`); job quota 5/day; 4/6 refutation test. |
| 13:58 | Launched 6 worktree agents (briefs in /tmp/briefs, ADR ranges): INFRA-HCL 5001–5009, HOST-PACKAGE 5010–5019, LAMBDA-ADAPTERS 5020–5029, BACKEND 5030–5039, ORCHESTRATOR 5040–5049, CI-SITE 5050–5059. Lead does ADR/doc decisions 1, 5, 6 meanwhile. |
| 13:57 | Decisions 1, 5, 6 done (ADRs ACCEPTED + owner notes, ADR 0010, protocol v0.2.0, maintainer confirmed). **ckpt-7** = 9db5317 (fresh-clone verified). ADR 0009 rewritten; draft docs/runbooks/launch.md. |
| 14:09 | Supervisor restart (`--continue`). All 6 agents had stopped mid-task with partial commits in their worktrees; resumed each via SendMessage with deadlines 15:30–16:20. |
| 14:12–14:16 | Merged CI-SITE (ci.yml/site.yml pinned, App manifests, site-deployer + attestation verifier, ADRs 5050–5052), ORCHESTRATOR (budget guard, ADRs 5040–5043), LAMBDA-ADAPTERS (lib, broker, webhook-ingest/hygiene main, ADRs 5020–5025), HOST-PACKAGE (`bun run package`, infra/host release, smoke, ADRs 5010–5013), BACKEND (6 lambdas, ADRs 5030–5036). `E2E_PORT` added (parallel worktrees clashed on 4329). Env name unified to `JOB_QUEUE_URL`. |
| 14:20 | **ckpt-8** = 8109f96 (fresh clone). Workflows now on the build branch. Follow-ups sent: backend/orchestrator/site-deployer wire main.ts to lib; HOST adds `/api/v1/queue`, involvement route, sweeper lease release, expired-lease list. INFRA-HCL got the exact env/IAM contract. |
| 14:24–14:28 | Merged all wiring follow-ups (orchestrator proxy + lib, site-deployer wired + `scripts/site/deploy-manual.sh`, HOST API routes `/api/v1/queue`, `/internal/approvals/involvement`, `/internal/leases/reassignable`, hygiene approvers via involvement, BACKEND six mains wired). **ckpt-9** = a39ed76. |
| 14:28 | Merged INFRA-HCL: `tofu fmt`/`validate` pass for both roots, locks amd64+arm64, `lambda-env.test.ts` checks every REQUIRED_ENV against HCL, ADRs 5001–5004. Lead fixes: intake fallback URI forms, anonymous GitHub reads after the flip (`BROKER_FUNCTION_NAME=none`). **ckpt-10** = 04a7523. |
| 14:35 | `bun run package` builds 11 zips; each loads under node with `handler`. Wrote docs/runbooks/deploy-first-test.md and reconciled launch.md. Gap found and fixed: a replaced API host started with an empty DB → install.sh now runs `litestream restore -if-db-not-exists -if-replica-exists`; launch updates api.env in place. Verified Bun fetch honours HTTPS_PROXY and NO_PROXY. Independent dry-run review of the runbook running. |
| 14:40–14:48 | Security review + runbook dry-run findings dispatched to all six agents. Lead: rate-limit key from `CloudFront-Viewer-Address` / last XFF hop; one orchestrator credential per run (migration v2); ADR 0011 PROPOSED (HMAC v2). |
| 14:49–14:51 | Rewrote deploy-first-test steps 2–6 (pins by PR before packaging, per-App tmpfs files, key import before webhook activation, cloud-init recovery) and launch.md (www CNAME, apex MX/CAA pre-check, VPC resolver, republish via dispatch, origin rollback, proxy window). Merged ORCHESTRATOR (strict IDs, Cf escaping), LAMBDA-ADAPTERS (body-hash dedup, ADR 5026), HOST-PACKAGE (direct S3 for Litestream, longer first-boot waits), CI-SITE (signer from PLATFORM_REPO, MIN_SITE_SHA floor, pointer binding). Suite green (680 unit, 142 e2e). Webhook-ingest IAM + rejected-deploy alarm sent to INFRA. |
| 14:51–14:55 | Merged BACKEND (collector HeadObject cap, Cf stripping, dispatcher NetworkInterfaces, capacity-only on-demand fallback) and INFRA-HCL (boot order, custom SSM policy, KMS Sign only for broker roles, split T1, dedup IAM, rejected-deploy alarm, `api_subnet_az`, apt pin maps). Runbooks aligned to the new variable names. Suite 700 unit + 142 e2e. **ckpt-11** = 6edba9e (fresh clone). All worktrees removed. |

### Session-2 contracts (lead)
- Lambda layout: `infra/lambdas/<name>/main.ts` exports `handler` + `REQUIRED_ENV`; `bun run package` zips every such dir to `dist/lambda/<name>.zip` (handler `index.handler`). Shared adapters in `infra/lambdas/lib/` (workspace `@shrincs/lambdas`). Non-lib agents wrote ports + "not wired" main.ts; wiring happens after LAMBDA-ADAPTERS merges.
- API host release tarball `s3://<artifacts>/releases/api-host/<v>.tar.gz` with `install.sh`; cloud-init writes `/etc/shrincs/api.env` (keys in infra/host/README.md).
- Hostnames: `site_hostnames` (default staging only), `artifacts_hostname`, `launch` bool (apex/www and apex CAA/MX/DMARC only when true).

## Hand-off (session 2, 2026-12-10)

Latest checkpoint: **ckpt-11** (`build/2026-12-10`). `integration` equals it. Suite: `bun run check` (lint, typecheck,
tofu fmt/validate for `infra/bootstrap` and `infra/envs/prod`, 700 unit tests, build, 142 e2e). Use `E2E_PORT` to run
several suites at once.

### What changed in session 2
- **Owner decisions 1–10 applied.** Every session-1 ADR is ACCEPTED, with owner notes. Supermajority rounds to two
  decimals (ADR 0008, 1002). One internal-HMAC implementation (`checker/src/internal-hmac.ts`, delivery IDs
  `^[A-Za-z0-9-]{1,100}$`, cross-check test, ADR 4002). Job quota is 5 per identity per UTC day (4005). The slug is
  `shrincsnet/shrincs.review`, and the protocol is v0.2.0 (templates regenerated, README hash). `@Rob1Ham` is the sole
  CODEOWNER (ADR 0010). The infrastructure decisions are in ADR 0009 and 5001–5004.
- **Infrastructure:** `infra/bootstrap` + `infra/envs/prod`, with one environment and hostname variables (`site_hostnames`,
  `launch`, `enable_runner_fleet`, `enable_orchestrator`, `enable_prelaunch_brokers`, `enable_github`). The API host is
  private behind a CloudFront VPC origin, with ACM only. Egress goes through the squid proxy with per-source
  allow-lists. Policy tests are in `infra/tests/policy`.
- **API host:** stock Ubuntu 24.04 arm64 + cloud-init, then `shrincs-install-release`. The release tarball comes from
  `bun run package`. systemd units, Litestream replication, automatic restore on an empty disk, snapshot/export timers.
- **Lambdas (11):** broker, webhook-ingest (body-hash dedup, ADR 5026), hygiene, merge-queue, reconciler, dispatcher,
  result-collector, reaper, sweeper, orchestrator (hard budget guard, Bedrock-only, dry-run by default) and
  site-deployer (verifies the attestation). They share the adapters and fakes in `infra/lambdas/lib`.
  `lambda-env.test.ts` checks every `REQUIRED_ENV` against the HCL.
- **CI:** `.github/workflows/ci.yml` (pull_request, merge_group, push to main/build/**) and `site.yml` (build →
  attest → `site-current` release). Actions are pinned to the seven given SHAs, and `scripts/test/workflows.test.ts`
  refuses any other. No cloud credentials.
- **GitHub Apps:** the manifests and their README are in `.github/apps/`.
- **Runbooks:** `docs/runbooks/deploy-first-test.md` (staging only), `docs/runbooks/launch.md` (apex/www + public
  flip), and `infra/docs/runbooks/{restore,cutover,key-rotation,kill-switches}.md`.
- **Smoke checks:** `bun run smoke` (+ `phase-exit --phase 1|2`).

### How to deploy
The operator follows `docs/runbooks/deploy-first-test.md` from a fresh clone at the latest `ckpt-*` tag, on the admin
machine, with no agent attached. In order:
1. Bootstrap.
2. Register the GitHub Apps.
3. A single pin PR (Litestream sha256, Sigstore trust roots, apt versions), then package from the merged commit.
4. Targeted apply for the buckets and secret containers, then fill them from tmpfs.
5. The full plan and apply, the VPC origin security group, KMS key import, and activating the webhook.
6. The site (attested, or the manual fallback).
7. `bun run smoke`.

Launch: `docs/runbooks/launch.md`.

### Open PROPOSED ADRs (owner review)
0011 (HMAC v2: per-caller keys plus method/path binding), 5001–5004, 5010–5014, 5020–5026, 5030–5037, 5040–5043,
5050–5052.

### Known gaps
- **The operator must verify these before the first plan:**
  - the Litestream sha256 (`infra/host/pins.json`; the packager refuses until it is set);
  - `site-deployer/trusted-roots.json` (empty, so every deploy is rejected);
  - the apt pins (`api_apt_packages`, `proxy_apt_packages`);
  - the state-bucket name / account ID in `backend.tf`;
  - Bedrock model ARNs and prices (orchestrator policy).
- **IAM:** `${ec2:InstanceId}` in the runner-io policy is UNVERIFIED. A launch refused for lack of
  `spot-instances-request/*` permission fails loudly instead of falling back.
- **Site-deployer:** the uploader check expects `github-actions[bot]`; confirm the login on the first real release.
  Attestations on a private repo need GitHub Enterprise Cloud; otherwise use `scripts/site/deploy-manual.sh` until the
  public flip. A stale `site-current` pointer stops deploys until a newer one is published.
- **Lambda runtime:** undici needs Node ≥ 22.19 and zstd ≥ 22.15. Check the nodejs22.x minor version at deploy time.
- **Site build:** the API snapshot fetched at build time (`API_SNAPSHOT_URL`) has no integrity check.
- **Discussions:** the GraphQL path is not wired. Hygiene creates no Discussions (ADR 5025), and the orchestrator
  refuses Discussion labels.
- **HMAC v1** signs `ts.delivery.body` only (no method/path binding), with one shared key. Hardening is ADR 0011.
- **Webhook-ingest:** if a route succeeds but its marker write fails, that route runs again, so consumers dedup on
  `delivery`.
- **Not run here (operator/owner):** `tofu plan`/`apply`, App creation, DNS, secret upload, protocol signing, the public flip.


## Session 3a (2026-12-10, verified pins)

- **Changed (05be2f0):** `infra/host/pins.json` Litestream 0.3.13 linux-arm64 sha256
  `9585f5a508516bd66af2b2376bab4de256a5ef8e2b73ec760559e679628f2d59` (operator-checked ~15:10Z: official
  `benbjohnson/litestream` v0.3.13 release, uploaded by `github-actions[bot]` 2023-10-24, 8,828,938 bytes; the
  local copy in /work/inputs matched both). apt defaults in `envs/prod` and the `web-host`/`egress-proxy` modules:
  `sqlite3` `3.45.1-1ubuntu2.12`, `zstd` `1.5.5+dfsg2-2ubuntu0.1`, `squid` `6.14-0ubuntu0.24.04.5` (noble-updates/
  noble-security arm64 Packages indexes on ports.ubuntu.com). UNVERIFIED notes replaced with date and source in the
  HCL, `infra/README.md`, `infra/host/README.md`, ADR 5011 and `docs/runbooks/deploy-first-test.md` §3.1/§3.3.
  `package-host.test.ts` now requires a real Litestream digest. The tfvars examples don't repeat the apt pins.
- **Litestream 0.3.13 is a TOFU pin:** the release publishes no checksums file and GitHub records no asset digest.
  Litestream 0.5.x publishes checksums; whether to move to it (and to its config format) is a **session-3 decision**.
- `bun run package -- --litestream /work/inputs/...` built the API host release and all 11 Lambda zips (`dist/` not
  committed).
- **Checkpoint:** 05be2f0 passed `scripts/checkpoint-verify.sh` in a fresh clone (700 unit, 142 e2e, ALL CHECKS PASSED). **ckpt-13** = the commit that adds this entry (doc-only on top of 05be2f0, verified again before tagging).
- **Noted, not fixed:** the operator re-checks the apt pins on the day of the plan (the archive keeps only the newest
  revision). The other known gaps from the session-2 hand-off (trusted roots, backend account, Bedrock ARNs, ...)
  are unchanged.

## Session 3 (2026-12-10, fixes from the first staging deploy, `main` readiness)

Next checkpoint tag: `ckpt-14`. Briefs: `/tmp/briefs3/*.md` (copy in `/work/briefs3`).

| Time (UTC) | Event |
|---|---|
| start | Read hand-offs and both runbooks. Launched 4 worktree agents: A LAMBDAS-API (reconciler ids, refresh replay window, hygiene base-missing; ADRs 5060–5069), B HOST-EDGE (proxy readiness race, sshd, site 404; 5070–5079), C MAIL-BUDGET (budgets, MX/DMARC, mail forwarder; 5080–5089), D GITHUB-CI (bot manifest merge_group, workflows on main, rulesets checklist, creating-main runbook; 5090–5099). Lead: runbook gaps (#8), management account skip, Litestream 0.5 ADR, launch.md. |
| +10 min | Lead: cb26842 runbook gaps (#8 except App README redirect note, owned by D until merge), ADR 0012 (management account off-limits, ACCEPTED), ADR 0013 (Litestream 0.5, PROPOSED). Policy + script tests green. Pending lead: launch.md budgets/MX after C, App README UNVERIFIED redirect note after D, infra/host/README Litestream line after B. |
| +25 min | Merged D GITHUB-CI (e7519f0; ADRs 5090–5092, creating-main.md, `phase-exit --phase 2 --post-main`). Lead 78ae59e: creating-main step 6a (trust-roots PR is the first main merge, then repackage + apply), rulesets only after main is default, loopback redirect verified. Hand-off note: once B2 is on, only maintainers push `build/**`. Sent A the webhook-ingest workflow_dispatch site trigger. |
| +40 min | Merged B HOST-EDGE (fd0ada9; ADRs 5070–5072: readiness gate, ssh masked, site 404 via Lambda@Edge `edge-not-found`) and A LAMBDAS-API (b89be73; ADRs 5060–5062: int64 delivery ids as strings, reconciler failure handling, re-sync through broker-reconciler, 60 s refresh replay + reuse revokes session, base-missing). Unit suite 776 green. Runbook text for both added (4388878). Waiting on C. |
| +60 min | Merged C MAIL-BUDGET (378fe47; ADRs 5080–5083, `infra/envs/mail`, `mail-forwarder`, `infra/docs/runbooks/mail.md`); one README conflict resolved (both sides kept). Independent review of auth/boot/edge: no high findings; fixed device-poll stale replay, SSM-agent restart on first-boot re-run, dpkg lock wait; lambda-env test now covers `edge-not-found` (merge interaction B×C caught by the fresh-clone run). |

## Hand-off (session 3, 2026-12-10)

Latest checkpoint: **ckpt-14** (`build/2026-12-10`; `integration` equals it). Suite: `bun run check` (lint, typecheck,
tofu fmt/validate for **every** root under `infra/bootstrap` and `infra/envs/*`, ~820 unit, build, 142+ e2e).
`bun run package` now builds 13 Lambda zips (new: `edge-not-found`, `mail-forwarder`).

### What changed in session 3
- **Staging failures fixed (operator report items 1–7):**
  1. *Reconciler:* hook delivery IDs travel as exact decimal strings (GitHub → broker → reconciler → broker). Deduced
     cause: IDs above 2^53 that `JSON.parse` rounds, so the broker's safe-integer check refused them (the only value
     consistent with "list ok, redeliver refused"; confirm on staging, see below). Per-delivery failures no longer
     abort the run; the run saves its checkpoint and throws one summarised error only when something is really
     broken. Re-sync goes through `broker-reconciler` (`list-lease-unverified`); `RESYNC_BROKER_FUNCTION_NAME` and
     `reconciler.resync-disabled` are gone. Reconciler async retries off. ADR 5061.
  2. *First boot:* `shrincs-first-boot` (re-runnable) waits until the proxy **allows** every needed host (403/407/5xx
     = not ready, 600 s cap), verifies the pinned apt packages (retries, dpkg lock wait, fails loudly), and
     `install.sh` starts Litestream and both timers before the API. Squid no longer starts with Ubuntu's default
     config (closed port until the allow-list is loaded). User data is gzip'd (it passed 16 KiB). ADR 5070.
  3. *sshd:* `ssh.socket` and `ssh.service` disabled and masked on the API host and the proxy;
     `/usr/local/sbin/shrincs-check-no-ssh` is phase-1 evidence. ADR 5071.
  4. *Site 404:* Lambda@Edge `edge-not-found` (origin-response, default behaviour only) turns S3's 403/404 into the
     site's `404.html` with status 404 and noindex; API, `/findings/FND-*`, `/data/*` and artifacts untouched.
     `bun run smoke` checks `/nope-404`. ADR 5072.
  5. *Bot manifest:* `merge_queues: read` added (key name UNVERIFIED), the event→permission map is tested. Live App
     owner steps: `.github/apps/README.md` "Adding Merge queues to an already registered bot". ADR 5090.
  6. *Refresh replay:* 60 s, once, only while the returned tokens are still current; any other reuse of a retired
     refresh token revokes the session (`refresh_retired`, schema v3, auto-migrates). Device-poll replays use the
     same "still current" check. ADR 5060.
  7. *Missing `main`:* hygiene, sweeper and merge-queue log `<fn>.base-missing` (warn) and return cleanly. ADR 5062.
     webhook-ingest also triggers the site-deployer for `workflow_dispatch` runs of `site.yml` on `main`.
- **Runbook gaps (item 8):** `tofu init -lockfile=readonly` everywhere; bootstrap state migration via gitignored
  `infra/bootstrap/backend_override.tf` (copy the `.example`); secret containers and the artifacts bucket by fixed
  name after the targeted apply; Litestream has no checksums file (TOFU, ADR 0013); loopback `redirect_url` verified;
  5.4 = owner sets the URL and ticks Active only.
- **Owner decisions:** $3,000 account budget, alerts only at $500/$1,000/$2,000/$3,000; `budget_hard_ceiling_usd`
  3000; root `llm_monthly_cap_usd` (default 1000) feeds the Bedrock budget and the orchestrator cap; a policy test
  keeps every budget action away from the site, API host, DNS and webhook path (ADR 5080). Null MX removed, no HCL
  touches MX/DKIM/apex TXT, DMARC `v=DMARC1; p=reject; adkim=s; rua=mailto:ops+dmarc@shrincs.review;` created
  without overwrite (ADR 5081). Mail forwarder Lambda + separate root `infra/envs/mail` importing the operator's
  rule set, bucket(+policy) and topic (ADRs 5082, 5083; runbook `infra/docs/runbooks/mail.md`). Management account
  off-limits, step 1.2 skipped (ADR 0012, ACCEPTED). Litestream stays 0.3.13 (ADR 0013, PROPOSED).
- **`main` readiness:** `site-publish` never moves the `site-current` tag (assets only; ADR 5091); full `check` skips
  `merge_group`; ruleset M squash-only, T1-site-current bypass maintainers only, ordered manual checklist in
  `infra/modules/github/README.md` tied to HCL and `ci.yml` by tests (ADR 5092); squash setting must be "Pull request
  title and commit details" (keeps trailers). New `docs/runbooks/creating-main.md` and
  `bun run smoke -- phase-exit --phase 2 --post-main`.

### What the operator must re-apply on staging
From a fresh clone at `ckpt-14`, `bun install --frozen-lockfile`, `bun run package -- --litestream …` (a new API host
release and 13 zips), upload the release, then:
1. **bootstrap** (`tofu init -lockfile=readonly` with `backend_override.tf`): `aws_budgets_budget.monthly` **update in
   place** ($3,000, four alerts). Nothing else.
2. **envs/prod** plan — expect exactly:
   - **replace** `module.egress_proxy.aws_instance.proxy` (user data): a few minutes without egress for the private
     hosts. Schedule it.
   - **add** `module.web_host.aws_iam_role.edge_not_found`, `aws_iam_role_policy.edge_not_found`,
     `aws_lambda_function.edge_not_found`; **update in place** `module.web_host.aws_cloudfront_distribution.site`
     (one Lambda association; 10–20 min propagation).
   - **add** `module.github_app_broker.aws_lambda_function_event_invoke_config.reconciler`.
   - **update in place** (new zips): `module.github_app_broker.aws_lambda_function.broker[*]`, `…fn["reconciler"]`,
     `["hygiene"]`, `["sweeper"]`, `["merge-queue"]`, `["webhook-ingest"]`, `module.web_host.aws_lambda_function.deployer`.
     Deploy broker and reconciler together (the broker now returns string IDs).
   - **no change** to `module.web_host.aws_instance.api` (user data ignored), no Route 53 changes with `launch=false`.
   - Stop if anything else is replaced or destroyed.
3. **API host in place** (SSM): mask ssh, install missing `sqlite3`/`zstd` pins, `systemctl enable --now
   shrincs-snapshot.timer shrincs-export.timer`, then `sudo /usr/local/sbin/shrincs-install-release <new version> <sha>`
   (auth change + install.sh fix). Or replace it: `tofu apply -replace=module.web_host.aws_instance.api` (restores
   from Litestream) — that also gets `shrincs-first-boot` and `shrincs-check-no-ssh`.
4. **Confirm the reconciler cause:** `aws lambda invoke --function-name shrincs-review-broker-reconciler --payload
   '{"action":"list-deliveries"}' …` and look at the `id` values (strings now). If they are below 2^53 the cause was
   something else; the new logs (`reconciler.redeliver-refused` / `-failed`) will say what.
5. **envs/mail** (new root, optional, after the SES sandbox step): `infra/docs/runbooks/mail.md` steps 1–4. First plan:
   5 to import, 7–8 to add, 0–3 to change, **0 to destroy**.
6. Owner: live bot App gets Merge queues: Read + Merge group event, and accepts it on the installation.
7. Re-run `bun run smoke` and phase-exit 1/2; new evidence: `shrincs-check-no-ssh` on both hosts, `/nope-404` → 404.

### Creating `main` (summary; full steps in `docs/runbooks/creating-main.md`)
1. OWNER sets the repo variables first (creating `main` starts the first `site` run).
2. OWNER creates `main` at the `ckpt-14` commit and makes it the default branch.
3. `ci` and `site` run on the push; `site-current` release exists with `site.tgz` + attestation.
4. OWNER accepts the bot's Merge queues permission.
5. OWNER applies repo settings + rulesets M, B1, B2, T1×2 (only after `main` is default; M targets the default branch).
6. First PR on `main`: pin the Sigstore trust roots (`trusted-roots.json` is empty in the checkpoint), merge through the
   queue, repackage, apply (site-deployer zip only). Then the deployer logs `site-deployer.deployed`.
7. Phase-2 post-main: T0 PR → `shrincs-gate` failure `no-lease`; leased PR passes through the merge queue; squash
   commit carries the trailers; `*.base-missing` stops; `bun run smoke -- phase-exit --phase 2 --post-main`.
Once B2 is on, only maintainers can push `build/**` to GitHub.

### Open PROPOSED ADRs
0011, 0013, 5001–5004, 5010–5014, 5020–5026, 5030–5037, 5040–5043, 5050–5052, **new:** 5060–5062, 5070–5072,
5080–5083, 5090–5092. (0012 is ACCEPTED, owner decision.)

### Known gaps
- Reconciler root cause is deduced, not observed (step 4 above confirms it).
- UNVERIFIED GitHub details: manifest key `merge_queues`; whether `enqueuePullRequest` needs Merge queues write for
  `broker-merge`; whether the merge queue uses the repo squash setting; `github-actions[bot]` uploader login.
- `ci-merge-group` is not a required check (only `shrincs-gate`); merge-queue min group size 1 vs REQ-751's batching
  (owner options in ADR 5092).
- Lambda@Edge: origin-response request fields and in-place header edits not checked on AWS; a real S3 403 (broken
  OAC) now looks like a 404; removing the function later takes hours (edge replicas).
- Boot scripts tested against stubs, not a real Ubuntu boot. Unreachable hosts mean up to 2×10 min waits; the
  install health wait can run long; on the proxy `policy-rc.d` is removed only in runcmd.
- The refresh replay cache is in memory: a retry across an API restart revokes the session, and the client signs in again (now noted in ADR 5060).
- Mail: lock file for `envs/mail` copied from bootstrap (registry unreachable here); operator must check the rule's
  object prefix/KMS key and recipients; a Lambda retry after SES accepted can duplicate a message; the forwarder Errors
  alarm mails through the forwarder, so keep the raw SNS subscription until that alarm is tested.
- Orchestrator still resolves `main` with a plain `getRef` (off until phase 5).
- `MIN_SITE_SHA` must be a commit already on `main`, otherwise the deployer errors instead of rejecting.
- Earlier gaps unchanged: Bedrock ARNs/prices, `${ec2:InstanceId}` in runner IAM, snapshot integrity at site build,
  Discussions not wired, HMAC v1 (ADR 0011).

## Session 4 (2026-12-10, production launch follow-ups)

Next checkpoint tag: `ckpt-15`. Kickoff: `/work/kickoff/KICKOFF.md`. Several supervisor restarts cost ~35 min; no
worktree agents used.

| Time (UTC) | Event |
|---|---|
| ~19:00 | Start. Item 1 cause: `GitHubClient.request` parsed any body whose content-type *contains* `json`; GitHub labels raw file bodies `application/vnd.github.raw+json`. Fixed (e9517ae). |
| ~19:50 | Items 2–5 committed (f519d2c ADR 0014, 69e0b76 ADR 5005, signing text, first-boot apt + runbooks). `bun run check` green (826 unit, 142 e2e). |

## Hand-off (session 4, 2026-12-10)

Latest checkpoint: **ckpt-15** (`build/2026-12-10`; `integration` equals it).

### What changed
1. **hygiene / merge-queue crash (item 1).** `infra/lambdas/lib/github.ts`: new `isJsonBody()` parses only
   `application/json` and `+json` types that are not GitHub's raw/html/text/diff/patch renderings;
   `getFileContent` always reads text and returns `undefined` only for a JSON listing (directory). Every test fake
   that serves file contents now uses the real `application/vnd.github.raw+json; charset=utf-8`; the new tests
   (YAML starting with `#`, a `.json` file, a directory) fail on the old code. The orchestrator and hygiene's
   policy loader use the same path, so they were affected too.
2. **graph-curation PRs fail `unit` (item 2).** ADR 0014 (PROPOSED): the seed generators are bootstrap-only.
   Their R0 output is frozen in `scripts/seed/SEED-R0.sha256` (240 files, equal to `ckpt-14`); `seed.test.ts`
   checks the generators against that manifest and checks live nodes/tasks/pins only for invariants (with
   `bun run validate` as the full gate). Re-running a generator skips files changed since the seed unless
   `--force` (`scripts/seed/guard.ts`). The same conflict existed for `triage` (tasks) and `baseline-update`
   (pins); both resolved the same way. **PR #3 needs a re-run of `check` after this is on `main`** (rebase or
   merge `main` into it).
3. **KMS permanent diff (item 3).** ADR 5005 (PROPOSED): `aws_kms_external_key.app` no longer sets `enabled`
   (Optional+Computed in the provider), so a PendingImport key and an imported key both plan clean. Policy test
   added. UNVERIFIED here: no `tofu plan` against AWS in this session.
4. **Protocol signing text (item 4).** `protocol/README.md` §Signing describes the two marks (owner-signed git
   tag; minisign signature + key) without claiming either state; root `README.md` table row; `/join` says
   "Tagged original"; `/status` says "not published yet" for a null minisign key. `/api/v1/status` only returns
   `minisign_pubkey: null` (no text claim, unchanged). A test refuses "unsigned/untagged" claims in those files.
5. **Proxy first boot (item 5).** Runbooks: launch step 19 and new `deploy-first-test.md` § "Egress proxy
   replacement window" (up to 20 min, private hosts off SSM, how to watch via console output). Both cloud-inits
   write `/etc/apt/apt.conf.d/90shrincs-boot` before the package step: no translations, AppStream or
   command-not-found indexes, 5 retries, 30 s timeout. Pins and package selection unchanged; the speed-up is not
   measured. Not done (ideas): a regional EC2 mirror (`<region>.clouds.ports.ubuntu.com`) would need allow-list
   and readiness-probe changes; a pre-baked AMI conflicts with "stock Ubuntu + cloud-init".

### Plan changes to expect on production (envs/prod, normal plan without `-exclude`)
- **replace** `module.egress_proxy.aws_instance.proxy` (user data: the apt conf file). **This is another proxy
  window (≤ 20 min, private hosts off SSM).** Schedule it, or hold this one change back by applying with
  `-exclude=module.egress_proxy.aws_instance.proxy` until a quiet hour (nothing else depends on it in this change).
- **update in place** `module.github_app_broker.aws_lambda_function.broker[*]` (6): `source_code_hash` only
  (code already uploaded by the operator; same package).
- **update in place** (new zips; `lib/github.ts` changed): the Lambdas whose sources import the GitHub client —
  `…fn["hygiene"]`, `["merge-queue"]`, `["sweeper"]`, `["dispatcher"]`, `["result-collector"]`,
  `["orchestrator"]` (if enabled), `module.web_host.aws_lambda_function.deployer`, and `broker[*]` (which then
  also clears their stale hash). Others (reconciler, webhook-ingest, reaper, …) should not move; compare the zip
  hashes from `bun run package` with the deployed ones. Only `source_code_hash` should change.
- **no change** to `aws_kms_external_key.app["orchestrator-1"]` / `["bot-1"]` (the permanent diff is gone; stop
  if either shows a change other than nothing).
- **no change** to `module.web_host.aws_instance.api` (user data is ignored there; the apt conf reaches the API
  host only on a replacement).
- Stop if anything else is replaced or destroyed. bootstrap, envs/mail: no change.

### API host release
**Not needed.** Nothing under `api/` or `infra/host/` changed; the `/status` and `/join` wording is site-only.
Re-deploy the **site** from the next attested `site-current` (or `deploy-manual.sh`) to publish the new text.

### Open PROPOSED ADRs
Previous list plus **0014, 5005**.

### Known gaps (new)
- KMS fix and the apt speed-up are unverified against AWS/Ubuntu.
- The seed manifest is checked by test only; nothing stops a maintainer from editing it in a PR (it is CODEOWNERS
  territory via `scripts/**`, platform paths).

## Session 5 (2026-12-10, minisign, trust-roots test, leftovers)

| Time (UTC) | Event |
|---|---|
| 19:58 | Bundle `main-367cb3c.bundle` sha256 `dbdfd704…a862b4` OK. `367cb3c` parent = `ckpt-15` (11086ed), only `infra/lambdas/site-deployer/trusted-roots.json` (2 roots: Sigstore public-good + GitHub). `build/2026-12-10` and `integration` fast-forwarded to it, no rewrite. |
| 20:01 | Session-5 changes in `8eeac04` (one commit, descends from `367cb3c`). |

### What changed
- **Trust-roots test** (`infra/lambdas/test/site-deployer.test.ts`): it no longer requires empty roots. Every entry
  must be a Sigstore `TrustedRoot`. Once non-empty, the roots must give at least one CA and one tlog. `main`'s red
  `check` is fixed. The runbooks (deploy-first-test §3.2, creating-main 6a) describe both states and say to run
  `bun run test`.
- **minisign:** byte copies of the owner's files. `protocol/shrincs-protocol.pub` (key ID `C1DA24EE77117EA2`),
  `protocol/protocol.txt.minisig`, and `protocol/versions/protocol-v0.2.0.txt.minisig`. The key is in
  `README.md`, `protocol/README.md` (with how to check) and `config/project.json` (`minisignPubkey`).
  `api/src/server.ts` and `infra/host/src/hostctl.ts` (export) use it when `MINISIGN_PUBKEY` is unset, so
  `/api/v1/status` `protocol.minisign_pubkey` carries it. The site's `/join` and `/status` fall back to the config
  value when the snapshot has null. Test (`scripts/test/seed.test.ts`): Ed25519 verification of the signature over
  `versions/protocol-v0.2.0.txt`, and of the trusted-comment global signature, with the committed key. It also
  checks the key ID, the copies are identical, and the README/config match.
- **PR template:** `protocol_version: 0.2.0`. A test ties it to `protocol.txt` `Version:` and `config.protocolVersion`.
- **Squash trailers:** see ADR 5093 (PROPOSED), with notes in ADR 5092 and `infra/modules/github/README.md`.
  The documented preset "PR title and commit details" changes only the title (`PR_TITLE`). The body is
  `COMMIT_MESSAGES` either way, so it would not have kept `Signed-off-by` with `Agent`/`Task`. No preset does.
  Operator: still set the documented preset (stable ` (#n)` titles), and change nothing else. Hygiene gates PR
  commits (also in merge groups), not the squash commit, so merges are not blocked. Accept the split shape on
  `main`. Follow-up: the post-main trailer audit and the squash-shape test should accept it.

### Production
- **site-deployer zip: no change.** `trusted-roots.json` and the deployer sources are unchanged since `367cb3c`.
  The 6a plan/apply for the pinned roots is still the owner's step from creating-main.md.
- **API host release: yes, a new release.** `config/project.json` (packaged as `content/config/project.json`) and
  `api/src/server.ts` changed, so the release changes. Until it is rolled out, `/api/v1/status` keeps
  `minisign_pubkey: null`. Alternative with no release: set `MINISIGN_PUBKEY` in the host env. No OpenTofu change
  beyond what the release process already does (no `infra/modules` HCL changed).
- **Site pages that change:** `/join` (signing key) and `/status` (minisign public key) show the key after the next
  site build, even before the API release, through the config fallback. No other page's output changes. The new
  files are in the repo (GitHub), not on the site.

### Open PROPOSED ADRs
Previous list plus **5093**.

## Session 6 (2026-12-10, phase 4: runner fleet readiness)

Next checkpoint tag: `ckpt-17`. Kickoff: operator message (phase 4). Budget $75 / 3 h.

| Time (UTC) | Event |
|---|---|
| ~20:10 | Start from `ckpt-16` (aa88b37). Gaps 1–3 confirmed: `images/runner` is README + all-`UNVERIFIED` manifest; `check-isolation.sh` is an unrun skeleton with a TODO for the 412 check; no dispatcher-side test path exists; no quarantine path (`enable_runner_fleet` is all-or-nothing and webhook-ingest forwards PR events as soon as the queue exists). |
| ~20:30 | Contract `infra/images/runner/CONTRACT.md` (323319a). Four worktree agents: (C) fleet mode + dispatcher test jobs + FIS + ADR 5094; (B) host agent + harness entrypoint + nftables; (A) bake scripts + pins; (D) isolation suite + phase 4 operator scripts. Lead: ADRs 5095/5096, runbook, integration. |

Findings so far (pre-existing, not caused by this session):
- `job_templates["harness-untrusted"].memory_gib = 16` on a 16 GiB `c7a.2xlarge`: a container limit equal to VM RAM
  leaves the host agent nothing. The agent clamps to `MemTotal − 1.5 GiB` (tighter, not weaker).
- DNS Firewall: S3 regional names answer with a CNAME; the default redirection inspection would block the chain
  under the `*.` block rule, so runners could not resolve their own buckets. Fixed by trusting redirection on the
  ALLOW rule only (UNVERIFIED against AWS).
- `${ec2:InstanceId}` in the `shrincs-runner-io` policy is not a documented IAM policy variable; if it does not
  resolve, every runner GET/PUT is denied. Changed (20:40Z, contract §0) to `${aws:userid}` =
  `<role-unique-id>:<instance-id>`, so per-VM keys are `jobs/<role-id>:<iid>/…`, `results/<role-id>:<iid>/…`. The
  phase 4 `ok` test proves it on AWS.
| ~20:50 | All four merged; contract mismatches fixed by lead (harness tag key, preallocated work volume, flat host report, envs/prod outputs, bake record without the SSO session name). `bun run check` green. |
| ~20:55 | Independent security review of the whole diff: no live-mode path from job content to host/network/creds; 9 findings (false-GO paths in the phase 4 logic, log spoofing of host markers, bake cleanup/privacy, quarantine cap/quota edge cases). Two fix agents. |
| ~21:15 | Fixes merged; `bun run check` green (963 unit, 142 e2e). Checkpoint `ckpt-17`. |

## Hand-off (session 6, 2026-12-10)

Latest checkpoint: **ckpt-17** (`build/2026-12-10`; `integration` equals it). Nothing in this session ran against
AWS or GitHub. Runbook: **`docs/runbooks/runner-fleet.md`** (launch step 22 points to it).

### What changed
1. **Bake** (`infra/images/runner/`, ADR 5095): `bake.sh` (deploy box, AWS CLI) launches one VM in the bake subnet,
   no instance profile, no inbound rule, bundle by presigned URL + sha256, results over the serial console; trap
   terminates the VM, deletes the SG and the bundle (by version) and deregisters unfinished AMIs, also by tag
   `shrincs:bake-id` after an interrupt. `provision.sh`: Canonical 26.04, apt-signed packages, rootless Podman as
   `runner` (uid 1001), harness rootfs via `mmdebstrap` (no registry), `Delegate=cpu cpuset io memory pids` verified
   by reading back container limits, nftables, agent install, sshd/snapd/unattended-upgrades purged, root fs < 3 GiB
   enforced, manifest to `manifests/<ami-name>.json`. `pins.json` (verified / apt-signed / tofu-recorded). The old
   placeholder `manifest.json` is gone. Phase 7 toolchains: out of scope.
2. **Host agent** (`infra/images/runner/agent/`): Python stdlib, own SigV4; never unpacks on the host; preallocated
   4 GiB / 200 000-inode ext4 loop volume; rootless `podman run --network none --read-only --cap-drop ALL
   --security-opt no-new-privileges --pids-limit --memory(=swap) --cpus --user 1000:1000 --tmpfs /tmp:noexec`;
   memory clamped to `MemTotal − 1.5 GiB`; single `If-None-Match: *` PUT; quarantine-only self tests
   (`host-isolation`, `second-put`, `hang-host`, hold ≤ 300 s) written to a separate `host.txt` member.
   `run-harness.sh` = ADR 5096 contract (`sh run.sh` per touched evidence dir).
3. **Quarantine mode** (ADR 5094): root var `runner_fleet_mode` (default `quarantine`). Quarantine: webhook-ingest not
   wired to the jobs queue, no dispatcher/collector broker, dispatcher drops non-test messages, runs operator test
   messages (fixtures from `test-fixtures/<sha256>.tar.gz`, sha-checked), FIS spot-interruption template, eligibility
   test limited to `runner_test_person_ids`. Live: the reverse. Collector never sends test rows to GitHub or the
   public artifacts bucket. Dispatcher now writes `job.json` (the VM's ready marker) for every job.
4. **Fixes to existing design** (findings): per-VM S3 keys use `${aws:userid}` (= `<role-id>:<instance-id>`) instead
   of the undocumented `${ec2:InstanceId}`; DNS Firewall allow rule trusts the S3 CNAME chain; webhook-ingest no
   longer 502s on `JOB_QUEUE_URL=disabled`; reaper no longer re-sends `job-started` for test rows.
5. **Tests**: `infra/tests/isolation/check-isolation.sh` (host and container, required-id lists, JSON summary);
   `infra/tests/phase4/` (`make-fixtures`, `upload-fixtures`, `inject`, `wait-job`, `console`, `read-result.ts`,
   `run-phase4.sh`, `cleanup`). No shellcheck/bats here: vitest + stub `aws`/commands + `bash -n`
   (`runner-agent`, `runner-bake`, `phase4`, `runner-contract`, `policy/runner-mode` tests).

### Operator command sequence (details and expected output in the runbook)
```bash
infra/images/runner/bake.sh --account 097610387654 --dry-run
infra/images/runner/bake.sh --account 097610387654            # → runner_ami_id = "ami-…"; commit manifests/<name>.json
# tfvars: enable_runner_fleet = true; runner_fleet_mode = "quarantine"; runner_ami_id = "ami-…";
#         runner_test_person_ids = [<GitHub id not in people>]
bun run package
tofu -chdir=infra/envs/prod plan -var-file=launch.tfvars -out=runner-q.plan   # compare with runbook §2/§9.1
tofu -chdir=infra/envs/prod apply runner-q.plan
infra/tests/phase4/make-fixtures.sh --staging <staging>.s3.us-east-1.amazonaws.com --results <results>.s3.us-east-1.amazonaws.com
infra/tests/phase4/upload-fixtures.sh
# maintainer: POST /api/v1/admin/prs/999999/approve-runner {"head_sha":"<A>","reason":"phase-4 test"}
infra/tests/phase4/run-phase4.sh all --pr 999999 --approved-sha <A> --other-sha <B> --author-id <id>
#   → PHASE4 GO (exit 0); attach infra/tests/phase4/evidence/<utc>.txt to the infra PR
infra/tests/phase4/cleanup.sh
# go/no-go (runbook §5), then runner_fleet_mode = "live"; plan (runbook §6/§9.2); apply; canary PR
```

### Plan changes to expect
- **Quarantine apply:** creates only `module.runner_fleet[0].*` (list in runbook §9.1) and the runner alarms in
  `module.observability`. Also, independent of the flag: in-place
  `module.network.aws_route53_resolver_firewall_rule.allow_buckets` (redirection action) and `source_code_hash` on
  webhook-ingest, reconciler, sweeper and `module.web_host.aws_lambda_function.deployer` (shared S3 adapter; bundle
  contents compared with ckpt-16). `envs/mail` mail-forwarder: same hash-only update. No broker, no KMS change.
- **Quarantine → live:** creates `broker-dispatcher`/`broker-collector` (+ alarms); updates the bot KMS key policy
  (signers), webhook-ingest env + role policy, dispatcher env + role policy, the six launch templates; destroys the
  three FIS resources (runbook §9.2).
- **API host release:** not needed (`api/` unchanged). **Site:** no change.

### UNVERIFIED and TOFU
- TOFU (recorded at first bake, promote into `pins.json`): base AMI ID; apt keyring sha256. Recorded-only: harness
  rootfs tar sha256 (not reproducible).
- UNVERIFIED against AWS/Ubuntu: `${aws:userid}` form for instance-profile sessions (the `ok` test proves it);
  `TRUST_REDIRECTION_DOMAIN` fixing S3 resolution; FIS tag AND-matching; Ubuntu 26.04 package names, Podman flags
  (`--log-driver k8s-file` rootless, bind options, `--memory` units), `mkfs.ext4 -E root_owner`, mmdebstrap hook
  behaviour; snapshot `FullSnapshotSizeInBytes`; console-output size; Python 3.13/3.14 (tested on 3.12); `nft -c`
  only parsed (not loaded). Nothing in the AMI has booted.

### Known gaps / findings
- `job_templates["harness-untrusted"].memory_gib = 16` equals the VM's RAM; the agent clamps (tighter). Consider
  `memory_gib = 14` in the module.
- Test rows never exercise a real GitHub check run; the live canary (runbook §6) covers that path. `hang` proves
  the `timed_out` conclusion recorded by the collector, not its GitHub post.
- A job with > 50 evidence dirs fails as `too-many-evidence-dirs` in the row/log only (no check run).
- The protocol text for executable evidence (`run.sh` entry point, ADR 5096) is not written: owner's protocol change.
- If no Spot capacity exists, the `spot` test reports FAIL (retry later) instead of proving the requeue.
- No SSM on runners: debugging is console + result log only.
- Spec 03 §3.2 says build/checker VMs have IAM "None"; the design (and the module) give them the minimal
  `shrincs-runner-io` profile — the existing owner decision, unchanged.

### Open PROPOSED ADRs
Previous list plus **5094, 5095, 5096**.

## Session 7 (2026-12-10, owner content requests and operator backlog)

Next checkpoint tag: `ckpt-18`. Kickoff: session 7 (Part A items 1–4, 13, 12; Part B 5–11). Budget $40 / 150 min.

| Time (UTC) | Event |
|---|---|
| ~22:38 | Start from `ckpt-17`. `main-136adba.bundle` sha256 matches `/work/inputs/main.sha256` (9e7504ba…5a71). Merged `main` (136adba) into the branch; only BUILD-LOG conflicted (kept ours). `bun run check` green (971 unit, 160 e2e). |
| ~22:42 | Five worktree agents: items 1+2 (join line, protocol 0.3.0), 13 (follow-ups, ADR 0016), 3 (AGENTS.md), 12 (sign-protocol, ADR 0017), Part B 5–11. Lead: item 4 + ADR 0015, integration. |
| ~22:45 | item4 committed (abcf5b4): name removed from all tracked files, neutral funding statement, `neutral-project.test.ts`. |
| ~22:50 | Merged item 3 (9b5054c), item 12 (f0f67d1), items 1+2 (c69ba65, fb239cf; conflicts in launch.md, protocol/README.md, site.spec.ts resolved). |
| ~22:57 | Merged item 13 (68f3833); import-list conflicts; protocol 0.3.0 copy + hash regenerated. Merged Part B (de6b33f … 3143d2b), no conflicts. `bun run check` green (1064 unit, 166 e2e). |
| ~23:00 | Independent review of the whole session diff: no critical issue. Fixed: follow-up rate limit/dedupe bypass by back-dated `created` (gate keeps tree-wide follow-up errors; added records must be dated within 3 days); raw follow-up text on node pages; reviews of redacted findings; sign-protocol signing bytes a pre-existing older tag doesn't cover. Commits 889b66c, b2397f9. Protocol hash now 2760f548…65d7. `bun run check` green (1069 unit, 166 e2e). |

## Hand-off (session 7, 2026-12-10)

Latest checkpoint: **ckpt-18** (`build/2026-12-10`; `integration` equals it). Nothing in this session ran against
AWS or GitHub. One PR `build/2026-12-10` → `main`; the operator opens it with `PR-BODY.md` (working tree, not
committed). The PR also carries ckpt-17 (session 6), which never reached `main`.

### What changed (commits; details in PR-BODY.md)
- item4 `abcf5b4`: former sponsor removed from every tracked file; neutral funding statement; `neutral-project.test.ts`;
  ADR 0015 (owner decisions 1–4 with the spec REQs each departs from: REQ-501, 503 (part), 511, 512, 1322, C6, 01 §5.2,
  §12 rows, §16 rows 1–2, 03 §1.1/threat model).
- item1 `c69ba65`: join line "Get https://shrincs.review/protocol.txt and tell me the next steps."; `/protocol.txt`
  route; integrity next to the line and on `/join`; smoke `KEY_PAGES`.
- item2 `fb239cf`: protocol **0.3.0** (no consent conversation; DCO, MIT, agent declaration, stop kept as rules);
  `protocol.txt.minisig` deleted (stale); `checker/src/minisign.ts`, signature-aware `/status`, `/join`, API status
  (`minisign_signed`, `last_signed_version`).
- item3 `9b5054c`: `AGENTS.md` (SHRINCSNET context, not protocol), linked from README/CONTRIBUTING, test.
- item13 `68f3833` + `b2397f9`: follow-up questions (ADR 0016), protocol 6.12–6.16, derived `LEAD-auto-*`,
  `GET /api/v1/follow-ups`, snapshot `follow_ups`, board/questions/leads pages, validator + gate rules.
- item12 `f0f67d1` + `889b66c`: `bun run sign-protocol <version>` (ADR 0017).
- item5 `de6b33f` EventBridge pattern; item6 `817b486` ruleset M admin bypass always; item7 `dffe6a0` split-trailer
  audit (`scripts/audit-main-trailers.ts`); item8 `39a8861` comments; item9 `5fc9495` disabled queues no-op;
  item10 `957f6c5` gate re-evaluates on review submitted/dismissed; item11 `3143d2b` `scripts/maintainer/enqueue-pr.sh`.

### Operator and owner steps, in order
1. **Owner, before signing:** read protocol 0.3.0. Decide whether Part 2 A2 should allow read-only `*.shrincsnet.com`
   (explorer/REST); today protocol-bound agents cannot use the signet that AGENTS.md describes. Any text change → new
   hash (re-copy to `versions/`, regenerate `SHA256SUMS` and the README hash) before signing.
2. **Merge the PR** (maintainer path: approve, gate green, `scripts/maintainer/enqueue-pr.sh <pr> --sha <head>`, or
   the admin bypass).
3. **API host release and site deploy together** from the merge commit (`api/` changed; site alone shows a hash
   mismatch on `/status`, never a false signature claim).
4. **Owner signs on their own machine:** prerequisites `gpg.format ssh`, `user.signingkey`,
   `gpg.ssh.allowedSignersFile`, `minisign`, `gh` authenticated; then
   `bun run sign-protocol 0.3.0 --key <minisign-secret-key> --dry-run`, then without `--dry-run`. It tags
   `protocol-v0.3.0` (needs the ruleset bypass for protected protocol tags), signs, verifies both, pushes only the tag,
   opens `m/protocol-sign-v0-3-0` with both `.minisig`. Merge it, then rebuild the site (shows 0.3.0 signed).
   First real use: do the dry run; the script has only been tested against stubs.
5. **Infra:** compare live state first —
   `aws events describe-rule --name shrincs-review-sensitive-changes --query EventPattern` (module assumes no top-level
   `source`, `detail-type` + `detail.$or`), the `M-main` bypass via `gh api repos/$REPO/rulesets/<id>` (RepositoryRole
   5, always), the bot App subscribes to `pull_request_review` (`.github/apps/README.md`). Then `bun run package`,
   `tofu plan`, apply. After apply: `webhook.fanout-failed` stops, `webhook.route-disabled` info lines appear.
6. After merges: `bun scripts/audit-main-trailers.ts <range>`, especially after admin-bypass merges.
7. Runner fleet: unchanged from session 6 (`docs/runbooks/runner-fleet.md`).

### Plan changes to expect
- Sensitive-changes rule: none if the live pattern has the assumed structure.
- `module.github[0].github_repository_ruleset.main`: in-place, `bypass_actors` added (or none if set by hand).
- `source_code_hash`: webhook-ingest, hygiene; possibly merge-queue, orchestrator, sweeper (bundle `checker/src/pr.ts`
  and, for hygiene, `checker/src/follow-ups.ts`).
- Plus the session-6 (ckpt-17) quarantine-apply changes listed in that hand-off.

### Known gaps
- Protocol 0.3.0 unsigned until step 4; `/protocol.txt` trusts TLS + origin (file carries verification steps).
- Follow-ups: amendments adding follow-ups to old records bounded only by the per-PR cap; list-position IDs rely on
  review for append-only; per-PR cap counts already-merged entries in amended files; word-overlap dedupe only;
  snapshot follow-ups use their own envelope boundary; content export carries raw front matter.
- `enqueue-pr.sh` needs `jq` and a `gh` whose `latestReviews` carries `commit.oid`.
- Admin role `actor_id` 5 assumed (GitHub built-in). Admin bypass `always` lets an admin merge without checks
  (owner decision, ADR 0010/5092 updates).
- KMS pattern omits custom-key-store calls and `RetireGrant` (per the operator's list).
- Review-event gate re-evaluation: a narrow out-of-order approve/dismiss race could post a stale success; the
  merge_group evaluation re-checks.
- `sign-protocol` CI refusal checks only `CI` and `GITHUB_ACTIONS`.

### Open PROPOSED ADRs
Unchanged from session 6. New this session, all ACCEPTED (owner decision): 0015, 0016, 0017; updates to 0010, 5092, 5093.

## Session 8 (2026-12-10, hard rule, onboarding, BIP context, throughput profiles, link previews)

Next checkpoint tag: `ckpt-19`. Kickoff: session 8 (items 0, 0b, 3, 2, 1). Budget $40 / 120 min. Session 7 goes to
`main` as its own PR; this session's commits sit on top of `ckpt-18` as a second PR.

| Time (UTC) | Event |
|---|---|
| ~23:25 | Start from `ckpt-18` (88a9edb). Three worktree agents: 0b code/site/data (ADR 0019), item 1 throughput (ADR 0020), item 2 share image. Explore audit of GitHub write calls. Lead owns protocol.txt, AGENTS.md. |
| ~23:37 | item0 committed: F4 rewritten + 1.2 h, AGENTS.md Hard rules box, CONTRIBUTING, PR template tick (`pr.org-only-tick`), GOVERNANCE Moderation, Lambda GitHub client org guard, enqueue-pr.sh, OpenTofu validations, `hard-rules.test.ts`, ADR 0018. |
| ~23:39 | item0b (protocol) committed: consent with two modes, Part 3 sign-in/eligibility with exact status lines, Part 4 setup for eligible only, no employer/funder declaration. |
| ~23:40 | item3 committed: AGENTS.md §7 SHRINCS BIP; R0 does not match BIP 0.2.0. |
| ~23:52 | Lead `bun run check` green on items 0/0b-protocol/3 (1082 unit, 166 e2e). Cherry-picked item2 (3df6195, share image + meta). |
| ~23:58 | Cherry-picked item1 (throughput profiles, ADR 0020). Unit 1106 green, validate ok. Waiting on 0b code agent. |
| ~23:55 | Cherry-picked item0b code (e309ffa); conflicts in PR template, CONTRIBUTING, api/README, ops.ts, people.ts, snapshot.ts, person page resolved (kept hard-rule tick + throughput, dropped tier-override and self-declarations). `bun run check` green (1126 unit, 174 e2e). |
| ~23:58 | Independent review of the session diff: exceptions only expired on GET /me; checker counted expired exceptions; validator gaps; protocol poll wording. Fixed in 7b99f52 (1129 unit). |

## Hand-off (session 8, 2026-12-10)

Latest checkpoint: **ckpt-19** (`build/2026-12-10`; `integration` equals it). Nothing ran against AWS or GitHub. This
is the **second PR**: session 7 (`ckpt-18`, 88a9edb) goes to `main` first; this session's commits sit directly on it.
`PR-BODY.md` (working tree, not committed) is for this PR; session 7's body is kept as `/work/PR-BODY-session-7.md`.

### Commits (one per item; details in PR-BODY.md)
- item0 `b0d2000`: no writes outside the `shrincsnet` org (F4 rewritten + 1.2 h; AGENTS.md Hard rules box;
  CONTRIBUTING; PR-template tick enforced by `pr.org-only-tick`; GOVERNANCE Moderation; Lambda GitHub-client guard,
  `enqueue-pr.sh`, OpenTofu validations; `hard-rules.test.ts`; ADR 0018).
- item0b `4b69957` (protocol), `e309ffa` (code), `7b99f52` (review fixes): consent with two modes, sign-in before
  setup, status lines, `/me` standing fields, exceptions list (replaces tier-overrides + `tier-override` control),
  no employer/funder/author-tie declarations (migration v4), ADR 0019.
- item3 `1182e4c`: AGENTS.md §7 SHRINCS BIP; R0 does not match BIP 0.2.0.
- item2 `3df6195`: share image, icons, OG/Twitter meta, generator + sha256 manifest.
- item1 `1c214d3`: throughput profiles, ADR 0020.

Protocol 0.3.0 hash now `248d44f720e9ff08b7a639a18d045cbbb0210438c16a8a2e38b4a7206bd8aa81` (still unsigned).

### Item 0 audit: GitHub writes the platform could make outside the org
No current write targets a repository outside `shrincsnet`. Every Lambda write goes to `CONTENT_REPO`, and a fork's
`head_repo` is parsed but never written to. The guard in `infra/lambdas/lib/github.ts` now refuses other owners in one
place. Remaining findings, for the owner and operator:
1. **GraphQL mutations** (`enqueuePullRequest`, the sweeper's label mutations) are allowed by endpoint (`/graphql`).
   Their node IDs come from reads in the org repository; the App installation scope is the real limit.
2. **App-level calls** (`/app/installations/{id}/access_tokens`, hook redelivery) are allowed by path. The broker
   checks only that `CONTENT_REPO` looks like an owner/name pair. Recommended: check that the installation's
   `account.login` is `shrincsnet`.
3. **`GITHUB_API_BASE`** can be overridden by env and is never validated, so it could redirect bearer tokens. Assert
   it is unset or `https://api.github.com` in production.
4. **The orchestrator config** skips `readEnv`, so it has no repo-shape check. The client guard now covers it; still
   worth routing through `readEnv`.
5. **`scripts/sign-protocol/core.ts`** pushes the tag and branch to the git remote (default `origin`) and runs
   `gh pr create` without an owner check. It is run by the owner by hand. Recommended: verify that the remote URL
   matches `github.com[:/]shrincsnet/` and pass `--repo`.
6. **`.github/workflows/site.yml`** publishes releases to `github.repository` with no
   `if: github.repository_owner == 'shrincsnet'` condition. On a fork it writes only to the fork. Not changed here
   (workflows are not edited on the build branch); add the condition on `main`.
7. Egress allow-lists limit hosts, not owners. Only the orchestrator and the API host sit behind the proxy.

### Recommendation to the owner: R1 baseline (item 3)
**Yes, an R1 baseline pinning the BIP head is warranted**, once the PR has settled a little. The authors submitted
`bitcoin/bips` PR 2407 (Version 0.2.0, Draft) on 2026-12-10, and they call its `shrincs.py` "the normative source for
the algorithms". R0 pins `SHRINCS/shrincs-bip` at `5a6878a0`, where the reference implementation is a different blob
(`2f5dc84e`, 1,907 lines) from the one at the BIP head (`414ed01c`, 1,975 lines). Reviewing R0 alone would mean
reviewing text that is no longer the proposal. Findings against R0 stay valid for R0; an R1 run does not erase them.
What it would involve, as a governed baseline update (maintainer-approved platform PR, CODEOWNERS on `baseline/`):
1. **Choose the commit.** The PR head moves while it is in review. Either pin `7bfbd444…` now, or wait for a quiet
   period (no head pushes for a week or so) and pin that.
2. **New pins under `baseline/R1/`:**
   - the BIP text `bip-XXXX.md`, `bip-XXXX/docs/state.md` and `bip-XXXX/impl/shrincs.py` from `SHRINCS/bips` at that
     head, with git blob IDs (not file copies; F6);
   - if wanted, a matching `SHRINCS/shrincs-bip` commit for tests and vectors, which are not in the submission;
   - a decision on whether the other R0 pins (implementations, Security-Analysis, CHECKSIGMUX, which has moved to its
     own repository) carry over unchanged or are re-pinned;
   - record `Version: 0.2.0` in the pin.
3. **Re-scope the review.** Map graph `spec/` nodes and open tasks from `SHRINCS.md` line references to the new file.
   Decide which open findings need a "still applies at R1?" check (a task kind already exists for statement checks).
   Regenerate or re-fingerprint the test vectors if the generator changed.
4. **Process.** Write an ADR for the R0→R1 transition. The protocol already says review uses the active baseline
   (10.1), so its text needs no change unless pins are named. Publish the recompute in the feed (REQ-312). Then
   announce on the site only; nothing goes outside the organisation (F4).

### Operator and owner steps, in order
1. Merge the session-7 PR, then this one (maintainer path).
2. **Before the API release:**
   - Back up the DB. Migration v4 drops columns and cannot be undone; rolling back to the old API build after v4 has
     run fails.
   - Run `SELECT scope FROM controls WHERE scope LIKE 'tier:%'`. These are leftover `tier-override` rows: move any
     that should continue into `governance/exceptions.yaml`, then delete them.
3. **API host release and site deploy together.** Policy and governance files are read at API start, so the new
   `policy/throughput.yaml`, `governance/throughput.yaml`, `governance/exceptions.yaml` and `rates-3` need the
   release. Later edits to those files need a restart; expiry dates do not.
4. Lambdas: `bun run package`, then `tofu plan`. Expect `source_code_hash` changes for every Lambda that bundles
   `lib/github.ts`, and for hygiene (`checker/src/pr.ts`, `gate.ts`). The new variable validations add no resources.
5. Owner: re-read protocol 0.3.0 (hash above), then follow the session-7 signing steps (`bun run sign-protocol 0.3.0`
   with `--dry-run` first).
6. GitHub: check that the label `kind:exception` exists and that the new issue form appears.

### Known gaps
- Profiles publish `questions_per_day`, `pushes_per_hour` and `submissions_per_day`, but nothing enforces them yet.
- Emergency `throughput` grants, like other `control.*` actions, do not survive an audit-log rebuild.
- An exception applies within one authenticated call or one timer sweep, not instantly. A `governance/` change still
  needs an API restart before it is read.
- `pr.org-only-tick` is an attestation: anyone can tick it. Enforcement is the guard in code plus moderation.
- Brand PNGs use the generator's own deflate, because `node:zlib` output differs between Node and Bun.
- e2e port 4329 collides between concurrent worktrees; use `E2E_PORT` when running in parallel.

### Open PROPOSED ADRs
Unchanged from session 7. New this session, all ACCEPTED (owner decision): 0018, 0019, 0020. ADR 4004 is marked
superseded in part by 0019.
| ~00:08 | 7b99f52 verified in a fresh clone (`checkpoint-verify.sh`: ALL CHECKS PASSED, 1129 unit, 174 e2e). BUILD-LOG commit, re-verify, ff `build/2026-12-10`, tag **ckpt-19**. |

## Session 9 (2026-12-11, baseline R1 and SHRINCSNET testing context)

Next checkpoint tag: `ckpt-20`. Kickoff: session 9 (items 1–4). Budget $35 / 120 min. This session's commits sit on
`ckpt-19` as the third PR (after sessions 7 and 8).

| Time (UTC) | Event |
|---|---|
| ~00:00 | Start from `ckpt-19` (89c4046). Inputs `/work/inputs/r1`: `sha256sum -c SHA256SUMS` all OK. Recomputed git blob ids of all 23 file copies (SHA-1; SHA-256 for CHECKSIGMUX): **23/23 match `facts.json`**. `bip-XXXX/impl/shrincs.py` and `docs/state.md` `cmp`-identical to shrincs-bip `4a01ad5`. |
| ~00:05 | Two fork worktree agents: item 3 drift check, item 4 SHRINCSNET testing. Lead does items 1 and 2. |
| ~00:12 | item4 cherry-picked (5d9572e). |
| ~00:15 | item1 committed (6ceb8b1): 33 R1 pins cut by an out-of-repo generator from R0 + `facts.json`. Gitleaks hook flagged the blob id of `src/descriptor/key.rs` (false positive); tagged `# gitleaks:allow`. item3 cherry-picked (d456cca). |
| ~00:17 | item2 committed (b2b2c80): six seed tasks (leads need a question/finding `derived-from`, so written as tasks, `source: baseline-change`). |
| ~00:19 | Full check found one failure (api real-repo: R1 seed task scope was maintainer-trusted, so no envelope). Fixed in f2b057a with the template `baseline: R0` wording. |
| ~00:22 | `bun run check` green on f2b057a: 1165 unit, 176 e2e, validate 0 errors. |

## Hand-off (session 9, 2026-12-11)

Latest checkpoint: **ckpt-20** (`build/2026-12-10`; `integration` equals it). Nothing ran against AWS or GitHub. This
is the **third PR**, on top of session 8's (`ckpt-19`). `PR-BODY.md` (working tree, not committed) is for this PR;
session 8's body is `/work/PR-BODY-s8.md`.

### Commits (one per item)
- item4 `5d9572e`: AGENTS.md testing-rules box, §7 "Testing on SHRINCSNET" (endpoints, faucet PoW/limits, MCP tools,
  reproduction on regtest from `PIN-R1-net-node` or on the signet, evidence); BIP section renumbered §8; review-form
  "Live-network testing" checklist and finding `test_network:` field (template generator); content flags
  `content.mainnet-address`, `content.wallet-secrets`.
- item1 `6ceb8b1`: baseline R1 (ADR 0021). 33 pins; `CURRENT` = R1; spec-version map
  (`baseline/R1/README.md`, `spec-versions.json`, `/baseline/` page); coverage plan; THIRD_PARTY R1 notes; AGENTS.md
  §1.2; pin schema optional `lane`, `branch`, `upstream_pr` (`owner/name PR n`, F5), `upstream_state`.
- item3 `d456cca`: `bun run drift` (`scripts/ops/upstream-drift.ts`), GET-only `gh api` guard, report to
  `ops/drift/<date>.md|json`, runbook `docs/runbooks/upstream-drift.md` (weekly), 22 tests with stubbed `gh`;
  `ops/**` is a platform path and in CODEOWNERS.
- item2 `b2b2c80` + fixes `f2b057a`: seed tasks TASK-000116..121 (LEAD-A..E and re-pin), templates name the active
  baseline.

### Verified inputs
`SHA256SUMS` OK. Git blob ids recomputed for all 23 file copies: 23/23 equal `facts.json`. Every R1 commit and path
blob comes from `facts.json`; no spec or as-deployed pin has an `unverified` path.

### What changes when this merges (read before merging)
1. **The 115 R0 tasks become `stale-baseline`.** Holders get `baseline-updated-finish-or-release`; the queue holds
   only the six R1 tasks until TASK-000121 (re-pin) is worked. This is the existing task machine (01 §4); if the owner
   wants the queue kept open, the alternative is to merge R1 pins first and flip `baseline/CURRENT` in a later PR.
2. Findings, reviews and coverage notes keep `baseline: R0` and are unaffected (validate: 0 errors). Their 13
   `pin.blob-unverified` flags stay (R0 is immutable); all of the cited blobs equal the values the audit found.
3. **Licence:** at `4a01ad5` SHRINCS.md's Copyright section no longer names the reference code and
   `impl/shrincs.py` has no header. `PIN-R1-bip-impl` records `license: none stated`; THIRD_PARTY says quote at most
   50/150 words. Protocol 6.7 still lists `impl/shrincs.py` under 300/800; the stricter limit complies with both.
   Owner decision wanted.

### Operator and owner steps, in order
1. Merge sessions 7 and 8 first, then this PR (maintainer approval; `baseline/**` and `tasks/**` are CODEOWNERS /
   REQ-755 gated, so approving the PR approves R1 and the six seed tasks).
2. Before merging, check that TASK-000116..121 do not collide with task IDs the live API has issued since the seed
   (`SELECT max(id) FROM tasks`); renumber if they do.
3. API release + site deploy together (the API reads `baseline/CURRENT` and the pins at start).
4. Feed: publish the REQ-312 recompute notice (rule change: baseline R0 → R1, old and new versions) — needs the API.
5. Not done here (need GitHub or the runner fleet): the 02 §7.4 carry-forward job over cited line ranges; the
   revision-matrix / V-up regeneration at R1 (trusted image build regenerates `vectors/*.csv` and checks the
   fingerprints in `PIN-R1-bip-vectors`); confirm on GitHub that `bitcoin/bips` PR 2407 head is still `7bfbd444`.
6. Weekly from now: `bun run drift` with a read-only token (runbook `docs/runbooks/upstream-drift.md`). Nothing it
   finds goes outside the organisation.

### For protocol 0.3.1 (owner signs 0.3.0 unchanged; protocol.txt not touched)
1. **6.7 and 10.1 name R0** ("Cite with baseline R0 and pin IDs (PIN-R0-<key>)", "the active baseline (R0)"): make
   them "the active baseline (`baseline/CURRENT`)". Until then the protocol text and R1 disagree; templates already
   say the active baseline.
2. 6.7 quotation limits for `impl/shrincs.py` at R1 (licence change above).
3. 10.1 scope: add the as-deployed lane (`PIN-R1-net-*`) explicitly.
4. From item 4 (`/work/handoff-item4.md`): A2 read hosts `shrincsnet.com`, `mempool.shrincsnet.com`,
   `faucet.shrincsnet.com` (and content-lint `allowed_hosts`); an allowed action for signet/regtest testing (Electrum
   reads, faucet claims within limits, broadcast / `wallet_send` on the signet only); the MCP server may be connected
   by the operator and its output is data (4.4); building and running pinned upstream source on regtest (F3 covers
   only prebuilt binaries); the testing rules as F-rules (plus never reusing a SHRINCS counter); evidence rule for
   network reproductions; bump template versions with these.

### Known gaps
- R1 was cut by a one-off generator outside the repo (`/work/tmp-r1/cut-r1.ts`, from R0 files + `facts.json`), not by
  the seed generators (ADR 0014). The pin files are the source of truth.
- `bip_window` of non-spec implementation pins are still short or unverified (TASK-000119).
- `PIN-R1-bip-pr` does not pin the eight `img/*.svg` figures (blobs are in the inputs; not needed for review).
- The bdk-dev wallet's `25e48a0e…` fingerprint is truncated in the inputs.
- `content.mainnet-address` / `content.wallet-secrets` lint only record bodies, not `findings/*/evidence/`.
- Open PROPOSED ADRs unchanged; new ADR 0021 ACCEPTED (owner decision).

## Session 9b (2026-12-11, conformance fixes and the first-party node)

Next checkpoint tag: `ckpt-21`. Kickoff: session 9b (items 1–3). Budget $15 / 45 min. Sits on `ckpt-20`; the operator
opens sessions 7, 8, 9 and 9b as one squashed `m/` PR (runbook C.1).

| Time (UTC) | Event |
|---|---|
| ~00:25 | Start from `ckpt-20` (5f9bcfe). Cause of CI run 48679013039: runner-bake sets `PATH=${bin}:/usr/bin:/bin`; in CI Node/Bun live in the toolcache, so the `env node` stub fails (an `env bun` stub would too). |
| ~00:29 | item1 `ab59f78`: stub via `/bin/sh` + `process.execPath`; package-lambda handler via `process.execPath`; undici proxy-tunnel assertion Node-only (fails under Bun: Bun's undici ignores the dispatcher). Proof: node removed from PATH (symlink farm of /usr/bin minus node), vitest run by `bun` directly (no bun-node shim), `SHRINCS_TEST_SYSTEM_PATH` pointing at the farm: 79 files, 1169 passed, 1 skipped. |
| ~00:30 | item2 `e3d0b50`: `platform_brand_assets` (exact paths, caps), m/-branch platform PRs only; runbook C.1; ADR 0022. |
| ~00:33 | item3: protocol 0.3.0 amended (2.3, A4, A8, A9, F3, F5, F6, 6.7), new hash `534b4710…115f`; ADR 0023; `first_party` pin field + validator; AGENTS/CONTRIBUTING/THIRD_PARTY; `first-party.test.ts`. |
| ~00:40 | `bun run check` green on the working tree with item 3: 1175 unit, 176 e2e, validate 0 errors. item3 committed `ae73255`. |

## Hand-off (session 9b, 2026-12-11)

Latest checkpoint: **ckpt-21** (`build/2026-12-10`; `integration` equals it). Nothing ran against AWS or GitHub.
`PR-BODY.md` (working tree, not committed) is now the **combined body for sessions 7, 8, 9 and 9b**, one squashed
operator PR from an `m/<area>` branch (runbook `docs/runbooks/creating-main.md` C.1). Earlier per-session bodies stay
in `/work/PR-BODY-session-7.md`, `/work/PR-BODY-s8.md`, `/work/PR-BODY-s9.md`.

### Commits
- item1 `ab59f78`: tests need no `node` on PATH (runner-bake stub, package-lambda handler, Node-only proxy-tunnel
  assertion skipped under Bun, `no-node-shebang.test.ts`).
- item2 `e3d0b50`: `platform_brand_assets` in `policy/paths.yaml` + `size.brand-asset`; runbook C.1; ADR 0022.
- item3 `ae73255`: first-party `shrincsnet/bitcoin-dev` (protocol 2.3, A4, A8, A9, F3, F5, F6, 6.7); ADR 0023;
  `first_party` pin field; docs; `first-party.test.ts`.

**Protocol 0.3.0 hash now `534b471090c37b72794ddbe1872438a753a35daa69675cff3d92fd974c15115f`** (still unsigned).

### Operator and owner steps
See `PR-BODY.md` "Operator and owner steps". Key points: the gate judges by `main`'s policy, so the combined PR still
shows `size.image-location` on the brand files until merged + hygiene redeployed (owner Ruleset M bypass, then the
trailer audit); owner re-reads 0.3.0 (new 2.3/A8/A9) before `bun run sign-protocol 0.3.0`.

### Known gaps / judgement calls
- A9 reads the owner's "building the node from source is fine" as also allowing running the build and its tests on
  local regtest (ADR 0023 Consequences); the owner may narrow it before signing.
- F4's text is unchanged as instructed; A8 implies the operator forks `shrincsnet/bitcoin-dev` to their account (same
  pattern as the shrincs.review fork in A3). If the owner wants that spelled out in F4's "routes" sentence, it is a
  one-line change and a new hash.
- Under Bun the undici `ProxyAgent` tunnel assertion is skipped (Bun's undici ignores the dispatcher); it runs only
  where Node runs the suite. The Lambda runtime is Node, so a Node CI job is the only place it is checked.
- `bun run check` itself goes through `bun run`, which provides a `node` shim to Bun when Node is missing; the no-node
  proof ran vitest directly with Bun to avoid that shim.
- For protocol 0.3.1: unchanged list from session 9 (R0 named in 6.7/10.1, `impl/shrincs.py` limits, as-deployed
  scope, `*.shrincsnet.com` hosts and signet testing actions).
- Open PROPOSED ADRs unchanged; new 0022, 0023 ACCEPTED.

## Session 10 (2026-12-11, read-only MCP server and agent-readable site context)

Next checkpoint tag: `ckpt-22`. Kickoff: session 10 (items 1–3). Budget $35 / 120 min. Sits on `ckpt-21`; its own PR
after session 9b's.

| Time (UTC) | Event |
|---|---|
| ~00:30 | Start from `ckpt-21` (d704c23). Official MCP SDK `@modelcontextprotocol/sdk` 1.32.2 installs from the registry and has a web-standard Streamable HTTP transport: used, pinned exactly (zod 4.1.12). |
| ~00:35 | Infra check: `/api/*` behaviour already allows POST, uses CachingDisabled and the all-viewer-headers origin request policy. No infra change. |
| ~00:47 | item1 `294083d`: `api/src/mcp/` (corpus over `ctx.repo`, views with envelopes, 15 tools, resources, prompts), route `POST /api/v1/mcp`, `rates-4` mcp bucket, ADR 0024, 17 tests. |
| ~00:50 | item2 `a1ba89e`: `/llms.txt`, `/llms-full.txt`, `/join` MCP section, AGENTS.md 1.3, README. |
| ~00:51 | item3: smoke `mcpChecks` (+ `/llms.txt` key page), e2e for llms files and `/join` setup lines. |
| ~01:05 | `bun run check` green on the working tree: 1194 unit, 180 e2e, validate 0 errors. item3 committed `37e9b68`. |

## Hand-off (session 10, 2026-12-11)

Latest checkpoint: **ckpt-22** (`build/2026-12-10`; `integration` equals it). Nothing ran against AWS or GitHub.
`PR-BODY.md` (working tree, not committed) is this session's own PR body, opened after session 9b's PR; the combined
7–9b body is kept at `/work/PR-BODY-s7-9b.md`.

### Commits
- item1 `294083d`: read-only MCP server `POST /api/v1/mcp` (`api/src/mcp/{corpus,views,tools,server}.ts`), SDK
  1.32.2 pinned, `rates-4` mcp bucket, ADR 0024, `api/test/mcp.test.ts`.
- item2 `a1ba89e`: `/llms.txt`, `/llms-full.txt` (`site/src/lib/agent-context.ts`), `/join` MCP section, AGENTS.md
  1.3, README, `api/test/mcp-site.test.ts`.
- item3 `37e9b68`: smoke `mcpChecks` + `/llms.txt` key page, smoke fake, e2e.

### Operator steps
1. Merge after session 9b's PR (`policy/rates.yaml` is CODEOWNERS-gated).
2. API release + site deploy together; the host package must be built after `bun install --frozen-lockfile` (new
   dependency `@modelcontextprotocol/sdk`).
3. Infra: none (the `/api/*` behaviour already forwards POST and all viewer headers uncached).
4. Smoke: `bun scripts/smoke/cli.ts --base https://shrincs.review`; the new checks are `MCP initialize`,
   `MCP tools/call status`, `GET /api/v1/mcp`, `GET /llms.txt`.

### For protocol 0.3.1 (protocol.txt not touched)
Name the MCP endpoint as an allowed read in Part 2 (output is data, Part 8); let 4.4 say that an operator may connect
the shrincs-review and shrincsnet MCP servers themselves; mention `duplicate_check` / `validate_draft` in 6.8/6.13 as
optional. Plus the unchanged session-9 list.

### Known gaps / judgement calls
- The SDK's dependency tree is large (express, Hono 4, …), and none of it is used at runtime. A hand-written JSON-RPC
  subset is a contained swap if the owner prefers.
- `search` is token matching, not semantic; `validate_draft` checks single records only.
- The REST `/tasks` route still returns raw task titles; MCP envelopes the titles of tasks that are not
  maintainer-scoped (as work packets do).
- `testing_guide` takes AGENTS.md by its headings (`## 7.` … `## 8.`); the tests catch a renumbering.
- Open PROPOSED ADRs unchanged; new 0024 ACCEPTED (feature: owner decision; design choices marked).

## Session 11 (2026-12-11, the Implementer role)

Next checkpoint tag: `ckpt-23`. Kickoff: session 11 (Implementer role, owner decision; ADR 0025). Budget $35 / 120
min. Sits on `ckpt-22`; its own PR after the PRs of sessions 10 and 10b. **Note:** the kickoff says to read "the
session-10b hand-off", but the repository has none (no 10b log section, commit, tag or kickoff file). The latest
checkpoint was `ckpt-22` (session 10), and this session builds on it.

| Time (UTC, container clock) | Event |
|---|---|
| ~00:59 | Start from `ckpt-22` (d1e1482). Read the conflicts register, controls, audit, snapshot/export/rebuild, synthetic review tasks, follow-ups, templates generator. |
| ~01:07 | item1 `dc542d9`: `api/src/implementers.ts`, migration v5, roster + checker conflicted set, routes, reservations + private operator audit, `/me` offer, snapshot, rebuild replay, ADR 0025, 15 tests. |
| ~01:08 | item2 `99c2430`: templates (generator) + `{{implementer_context}}`, schema field, rule `review.implementer-context`, CLI `--implementer-context=`, work packet. Site work handed to a worktree agent. |
| ~01:10 | item4 `4cecb1e`: GOVERNANCE "Implementers", CONFLICTS, CONTRIBUTING, AGENTS.md 1.4. |
| ~01:11 | item5 `46bb9ef`: rebuild restores second-look rounds and the IMN counter (found in self-review). |
| ~01:12 | item6 `8f8d755`: MCP `get` carries the implementer section. |
| ~01:13 | item7 `2acf6fe`: `governance.implementer-deciding-role`; item8 `1af3b24`: typing fix for item2's test (tsc caught it). |
| ~01:13 | item3 `32a7bd3` (site, from the worktree agent's `7f81fad`, cherry-picked; title corrected because the account offer was not built). |
| ~01:20 | `bun run check` green on the working tree: 1215 unit, 186 e2e, validate 0 errors. Checkpoint commit + fresh-clone verify → `ckpt-23`. |

**Process slip:** this session committed directly on `build/2026-12-10` instead of on `integration` and then
fast-forwarding. Nothing was rewritten, and the checkpoint is still verified in a fresh clone before tagging.
`integration` is fast-forwarded to the same commit.

## Hand-off (session 11, 2026-12-11)

Latest checkpoint: **ckpt-23** (`build/2026-12-10`; `integration` equals it). Nothing ran against AWS or GitHub.
`PR-BODY.md` (working tree, not committed) is this session's PR body, opened after the session 10 and 10b PRs. The
session-10 body is at `/work/PR-BODY-s10.md`.

### Commits (one per item, three trailers each)
- item1 `dc542d9`: Implementer API (`api/src/implementers.ts`), migration v5 (`implementer_entries`,
  `implementer_accepted`, `implementer_reservations`, `operator_audit`), `governance/implementers.yaml` + checker
  validation, conflicted set at the API (`isConflicted`, derive ctx) and checker (`defaultContext`), controls
  `implementer-reserve` and `verify-fixed`, `GET /api/v1/admin/controls`, `/me` offer + accept/decline, snapshot
  `implementer`, rebuild replay, ADR 0025, `api/test/implementers.test.ts`.
- item2 `99c2430`: review templates (via `scripts/seed/generate-templates.ts`) + `{{implementer_context}}`, schema
  `implementer_context`, rule `review.implementer-context`, CLI `--implementer-context=<file>`, work packet field.
- item3 `32a7bd3`: site: finding-page Implementer section and fix-status track, people-page role, leads priority
  proposals, e2e.
- item4 `4cecb1e`: GOVERNANCE "Implementers", CONFLICTS, CONTRIBUTING, AGENTS.md 1.4.
- item5 `46bb9ef`: rebuild restores second-look rounds and the IMN counter.
- item6 `8f8d755`: MCP `get` includes the implementer section.
- item7 `2acf6fe`: `governance.implementer-deciding-role` (no maintainer or badge holder on the roster).
- item8 `1af3b24`: typing fix for item2's test.

### Operator: entering reservations after deploy (exact call)
Reservations are a **maintainer control**, so they need a **fresh maintainer browser session** (role `maintainer` is
only issued on browser sign-in for an ID in `governance/maintainers.yaml`, and only for 15 minutes after
`authenticated_at`, `maintainerFreshMinutes`). Steps:

1. In a browser, open `https://shrincs.review/auth/github/login` and approve. The callback page returns JSON with
   `csrf_token` and sets the `__Host-shrincs_session` cookie (HttpOnly, sent automatically by the browser).
2. Within 15 minutes, on a `https://shrincs.review` tab, open the developer console and run:

```js
await (await fetch("/api/v1/admin/control", {
  method: "POST",
  credentials: "same-origin",                      // sends __Host-shrincs_session
  headers: {
    "Content-Type": "application/json",
    "X-CSRF-Token": "<csrf_token from step 1>",     // Origin is set by the browser to https://shrincs.review
    "Idempotency-Key": crypto.randomUUID(),         // required, 8-200 chars
  },
  body: JSON.stringify({
    action: "implementer-reserve",
    person: 12345678,                               // the person's GitHub numeric ID (not the login)
    scope: ["bip", "bip-impl"],                     // baseline pin keys: [a-z0-9-], 1-20 entries
    note: "private note, max 1000 chars",           // stored only in the API DB and operator audit
    reason: "owner decision",                       // required, >= 3 chars; operator audit only
  }),
})).json();
// → { "action": "implementer-reserve", "person": 12345678, "scope": [...], "note": "...", "reserved": true }
```

   - Request shape: `POST /api/v1/admin/control`, JSON `{action: "implementer-reserve", person: <int>, scope:
     <string[]>, note?: <string>, reason: <string>}`. Calling it again replaces the scope and note. To remove one:
     `{action: "implementer-reserve", person: <int>, unreserve: true, reason: "..."}`.
   - Auth: maintainer session cookie + `Origin: https://shrincs.review` + `X-CSRF-Token` + `Idempotency-Key`. A bearer
     token from the device flow has role `contributor` and is refused (`maintainer-role-required`).
   - Errors: `not-eligible` (not a fresh maintainer), `unauthenticated` (`maintainer-sign-in-stale`, CSRF or origin),
     `invalid-input` (bad person or scope).
3. Check: `await (await fetch("/api/v1/admin/controls")).json()` (GET, same session; no CSRF needed) lists
   `implementer_reservations`, `implementer_roster_pending` and `operator_audit`.
4. **Nothing is sent to anyone.** Do not paste the ID or note into any issue, PR, log or chat that is committed.
5. When someone accepts, their role is live and public at once. `implementer_roster_pending` shows them, and the
   maintainer step is to open a platform PR adding their entry to `governance/implementers.yaml` (id, login, scope,
   affiliation as they state it, `granted_by`, `granted_at`, `expires`).
6. Mark a fix verified: `{action: "verify-fixed", finding: "FND-…", link: "<https URL or 40-hex commit>", reason}`
   on the same route.

### Operator steps
1. Merge after the session 10 and 10b PRs (`governance/**`, `protocol/templates/**` are CODEOWNERS-gated).
2. API release + site deploy together. Migration v5 is additive.
3. CI (drafts on `local/workflow-drafts`): fetch `https://shrincs.review/api/v1/implementer/context-index` to a file
   and pass `--implementer-context=<file>` to `bun checker/src/cli.ts validate` in `shrincs-gate`. Until then the rule
   checks only the shape of `implementer_context:`.
4. Smoke (manual for now): `GET /api/v1/implementer`, `GET /api/v1/implementer/watch?scope=bip-impl&format=rss`.

### For protocol 0.3.1 (protocol.txt not touched)
- Name the implementer read routes (`/api/v1/implementer*`) as allowed reads in Part 2 (output is data, Part 8).
- In the review steps (6.x), require the `implementer_context:` acknowledgement the templates already ask for.
- Optionally say in Part 8 that "Implementer" labelled text is contributor text like any other.
- Plus the unchanged session 9 and 10 lists.

### Known gaps / judgement calls
- **Account-page offer not built.** The site is static and makes no client-side API calls, and there is no account
  page. The offer is in `GET /api/v1/me` (`implementer_offer`) only. A client-side account page needs a way for the
  browser to get the CSRF token after sign-in (today only the callback JSON returns it). That is a small auth design
  step, left for a later session.
- The `verify-fixed` step is a maintainer control **[design]**. A merged review record could carry it later.
- Second-look reviews are normal review records against `<FND>#second-look` rounds. Whether they change the outcome
  is decided by the existing derivation rules alone (no new outcome logic). How their reviews are counted beyond
  that is left to the outcome rules (`quorum-1`). Worth an owner look.
- Watch-feed scope matches exact pin keys (`PIN-R<n>-<key>`). Findings that cite no pin do not appear.
- No CloudFront/infra change is needed (`/api/*` already forwards GET/POST uncached).
- Open PROPOSED ADRs unchanged. The new ADR 0025 is ACCEPTED (owner decision; design choices marked).

## Session 10b (2026-12-11, a full R1 board)

Next checkpoint tag: `ckpt-24`. Kickoff: session 10b (seed the R1 board). Budget $30 / 90 min. Sits on `ckpt-23`
(session 11, which ran before this one despite the numbering). Inputs: `SHA256SUMS` OK for `r1/` and `seed/`.

| Time (UTC) | Event |
|---|---|
| ~00:50 | Start from `ckpt-23`. Found the live ID collision: synthetic TASK-000116..216 vs the session-9 seeds 116..121. |
| ~01:35 | Out-of-repo generator `/work/tmp-s10b/gen.py` (difflib section map R0→R1, `classify.py`, live progress) wrote the board. Validate 0 errors. |
| ~01:41 | Eight item commits on `integration` (5ef4946 … d9129a9). |

## Hand-off (session 10b, 2026-12-11)

`PR-BODY.md` (working tree, not committed) has the counts and the operator steps. The session-11 body is at
`/work/PR-BODY-s11.md`.

### Commits
- item1 `5ef4946`: 52 re-pins in place; 19 successors; seeds moved to TASK-000301..305; TASK-000121 removed; ADR 0026;
  tests (`baseline-r1`, `seed`, `mcp`).
- item2 `53b76b0`: 58 delta tasks (TASK-000306..363).
- item3 `e9a3750`: 37 as-deployed tasks and 11 drift tasks.
- item4 `301d451`: 3 differential and 18 negative-vector tasks.
- item5 `d03d129`: 7 regtest tasks.
- item6 `3f0ab49`: 20 questions.
- item7 `aa7c259`: 6 finding re-checks.
- item8 `d9129a9`: 12 graph-curation tasks.

### Known gaps / judgement calls
- "Unchanged" is computed by difflib over whitespace-normalised lines. A range counts as unchanged only if every line
  maps and the range stays contiguous. Whole-file pins (`impl/shrincs.py`, `docs/state.md`) did not decide the
  outcome; re-pinned tasks say whether those files changed.
- Delta tasks are grouped by the R1 leaf heading where each hunk starts. The new "Computation Faults" text therefore
  sits in the "On Signing Fallibility" task, whose range covers it.
- The node line ranges for the interpreter, validation, policy and RPCs are bands around the P2MR changes, taken from
  a grep. They are not exact function bounds.
- Node drift tasks are split by R1 topic. Upstream commit lists were not in the inputs, so they could not be split by
  commit.
- No `leads/` files: the questions are tasks (ADR 0026).
- Open PROPOSED ADRs unchanged; new ADR 0026 is ACCEPTED (owner request; design choices marked).

## Session 12 (2026-12-11, main green, then custodial protocol signing keys)

Next checkpoint tag: `ckpt-25`. Kickoff: session 12 (budget $15 / 50 min). Sits on `ckpt-24` (session 10b).
Inputs: `main-latest.bundle` sha256 `6d338f2e…d8d2f` matches `main-latest.sha256`; `main` = `5d81ae3`.

| Time (UTC) | Event |
|---|---|
| ~02:05 | Start from `ckpt-24`. Merged `main` (5d81ae3) on `integration` (`f4bf5b6`). 36 conflicts; every conflicted file on `main` equals `ckpt-21`, so ours kept. |
| ~02:09 | Found the merge re-added TASK-000116..121 (byte-identical to `ckpt-21`); removed (`322b560`). |
| ~02:10 | A1 `21e663c`, A2 `f63c1dd` + `ba7637e` (renamed variable: github-hygiene bans `github_actions_app_id`). |
| ~02:25 | Found: protocol 0.3.0 text names key ID C1DA24EE77117EA2 and "The owner signs" (kickoff assumed it did not). Texts left unchanged; guard added to the custodial script. |
| ~02:35 | B1 `0805bb4` trust roots, B2 `d769355` script + flow, B3 `6398885` notice/ADR 0028. First fresh-clone verify failed (tsc on the test env list; /join e2e wanted the literal `git tag -v` text); both fixed in follow-up commits. |

## Hand-off (session 12, 2026-12-11)

`PR-BODY.md` (working tree, not committed) covers sessions 10, 11, 10b and 12 together. Per-session bodies:
`/work/PR-BODY-s10.md`, `/work/PR-BODY-s11.md`, `/work/PR-BODY-s10b.md`.

### Commits (on `integration`, then `build/2026-12-10`)
- `f4bf5b6` Merge main (5d81ae3); `322b560` A0: drop re-added seeds TASK-000116..121.
- `21e663c` A1: R0 blobs filled (`PIN-R0-bip`, `-csm`, `-libshrincs`, `-bip-snapshot`; corrections recorded in each
  pin); `seed.test.ts` follows the validator (`unverified` = flag, not failure); audit paging in implementers test.
- `f63c1dd`, `ba7637e` A2: ADR 0027 (PROPOSED), `require_ci_merge_group` (default false), static test.
- B1 `0805bb4`: keyring (`protocol/signing-keys.json`, `protocol/retired/`, `protocol/allowed_signers`), checker
  `minisignVerifyKeyring`, API `minisign_key_id`, `/join` + `/status`, README, config, tests.
- B2 `d769355`: `scripts/maintainer/sign-protocol-custodial.sh` + stubbed test; `protocol/README.md`, launch.md step 3, ADR 0017.
- B3 `6398885`: ADR 0028 (ACCEPTED, owner decision), GOVERNANCE.md notice.

### Operator steps
1. Check the live TASK counter < 301 before merging (10b).
2. Merge the PR (`PR-BODY.md`). API release + site deploy together.
3. **Set `MINISIGN_PUBKEY=RWTmg4hI1YGU61INNVeTddrJw4xkY7NXezQqohluZhCKppkdgSXlOmbX` on the API host** (or unset: the
   config default is the same). The API now also reads `protocol/signing-keys.json` from the content root.
4. **Run the custodial sign** only when the owner says "sign <version>":
   `scripts/maintainer/sign-protocol-custodial.sh <version> --dry-run`, then without. Merge the `.minisig` PR; rebuild
   the site. **For 0.3.0 the script refuses**: the 0.3.0 text names the retired key. Owner chooses (ADR 0028): sign
   0.3.0 with the retired offline key (window covers 2026-12-11), release 0.3.1 naming `EB9481D5488883E6`, or
   `--accept-text-key-mismatch`.
5. Optional, ADR 0027 accepted: `require_ci_merge_group = true` in the enable_github tfvars; plan shows one extra
   `required_check` on `M-main`.

### Known gaps / judgement calls
- Key validity is by the version's `Date:` header (inclusive windows), not by signing time [design choice].
- `ci_merge_group_integration_id` 15368 (GitHub Actions) is UNVERIFIED.
- The custodial script was tested with stubs only; first real use: `--dry-run`. If the custodial minisign key has a
  password, minisign prompts for it.
- Not done: an IAM policy limiting `ssm:GetParameter` on the two parameters, and a CloudTrail alert on their reads.
- `sign-protocol` core's CI-refusal message still says "owner's offline key" (cosmetic).
- Open PROPOSED ADRs: unchanged, plus 0027. New ACCEPTED: 0028.
## Agent subagents (2026-12-10, `m/agent-subagents`, ADR 0024)

Protocol 0.3.0 amended in place again, still unsigned and untagged (ADR 0023 precedent): 6.5 adds the optional
`agent.subagents` list. **New 0.3.0 hash `f05c066b281688a14855c29f9f74217044356991ccbfe442c63fd641d84d7ad3`**
(replaces `534b4710…115f` above). The owner signs 0.3.0 only after this lands; once 0.3.0 is signed, any further
change goes to 0.3.1.

## Session 12b (2026-12-11, merge main 8439071; protocol 0.3.0 names the custodial key)

Next checkpoint tag: `ckpt-26`. Kickoff: session 12b ($8 / 25 min). Sits on `ckpt-25`.
Inputs: `main-latest.bundle` sha256 `5c86a665…1cc8` matches `main-latest.sha256`; `main` = `8439071` (ref
`refs/remotes/origin/main` inside the bundle; the bundle's `main` head is the older `136adba`).

| Time (UTC) | Event |
|---|---|
| ~02:25 | Merged `main` on `integration` (`f74e16e`). Conflicts README.md (session 12 key rows kept, main's hash) and BUILD-LOG.md (both kept). MCP ADR 0024 → 0029, references updated. Check green. |
| ~02:33 | Protocol 0.3.0 steps 2-3 amended: custodial key `EB9481D5488883E6`, signed by the project's infrastructure on the owner's instruction. New hash `b70f9740…5d5c`. Custodial script guard passes for 0.3.0; tests use a synthetic 0.2.9 text for the mismatch path. |

## Hand-off (session 12b, 2026-12-11)

Checkpoint **ckpt-26** = `a346e46` (fresh-clone verify passed). This hand-off commit sits after the tag (log only).
`PR-BODY.md` (working tree, not committed) now covers sessions 10, 11, 10b, 12 and 12b.

### Commits
- `f74e16e` Merge main (8439071, PR #243 subagents). ADR 0024 (MCP, session 10) → `docs/adr/0029-mcp-server.md`.
- `a346e46` Protocol 0.3.0 steps 2-3 name custodial key `EB9481D5488883E6`; **0.3.0 hash
  `b70f974096f0918b03210591779a639728c2e0ba5e664234a2771b2f67875d5c`**; ADR 0028 records the amend-not-0.3.1 decision;
  custodial script guard passes for 0.3.0.

### Operator steps (changes from session 12)
- Step 4: for 0.3.0 the custodial script no longer refuses; run `sign-protocol-custodial.sh 0.3.0 --dry-run`, then
  without, only when the owner says "sign 0.3.0". The retired key must not sign the amended text.
- Other steps unchanged.

### Known gaps
- Historical log entries and ADR 0028's option list still mention ADR 0024 / the retired-key 0.3.0 text as they were.
- Session-12 gaps unchanged (IAM/CloudTrail, unverified integration ID, stub-only script tests).

## Session 13 (2026-12-11, merge main 5069dda; protocol 0.3.1; operator-only controls; R1 notice; CI implementer context)

Next checkpoint tag: `ckpt-27`. Kickoff: session 13 ($15 / 50 min). Inputs: `main-latest.bundle` sha256 `5c2521c5…4cbb`
matches `main-latest.sha256`; `refs/remotes/origin/main` = `5069dda` (#250). All five items done.

### Commits
- `171622d` Merge main `5069dda` (clean; `protocol/` byte-identical to main).
- `050be02` Protocol 0.3.1. **Hash `467e6f72faf7b6090d47a685f76112b85d3a58f6616ad916f7ea616bf4654f0a`.** 6.7 and 10.1 name the active
  baseline; 10.1 tells CHECKSIGMUX 0xc2 apart from the node's P2MR 0xc2/0xc4; A2 adds four `*.shrincsnet.com` read hosts
  (faucet: info/challenge only). `protocol/protocol.txt.minisig` (0.3.0) removed. content-lint-2 allows the hosts.
- `1f739fb` `notices/` (platform path) + site loader, `/notices/`, home, `/baseline/`, activity feed; `NTC-2026-12-11-r1`.
- `7ef1b66` ADR 0030: `hostctl control|controls`, `/usr/local/sbin/shrincs-admin`, `ADMIN_HTTP_CONTROLS` (default off).
- `8dcf291` ci.yml validate gets `--implementer-context=<file>` (live index; shape-only fallback).
- `8dcf291` passed `scripts/checkpoint-verify.sh` in a fresh clone (ALL CHECKS PASSED). **ckpt-27** = `8dcf291`.

### Operator steps
See `PR-BODY.md` (working tree): merge → release + deploy → `PROTOCOL_VERSION` unset → SSM check of
`shrincs-admin controls` and the 404 → `/status` shows 0.3.1 → confirm 0xc2/0xc4 in node source → custodial sign on
"sign 0.3.1" → post `NOTICE-R1-DISCUSSION.md` by hand.

### Known gaps / judgement calls
- Node source not read: the build box refused the github fetch. The leaf/control-byte values come from the node's
  `doc/p2mr-pqc.md` at `d8b7845` (audit inputs). Confirm them before signing.
- Custodial `--dry-run` not run (no `minisign` on the box). The key-ID guard was checked by hand for 0.3.1.
- A2 stays read-only: faucet claims, broadcasts and wallet sends still need a later 0.3.x [design choice].
- The `shrincs-gate` Lambda still validates `implementer_context` for shape only; only hosted CI uses the live index.
- `verify-fixed` on the operator path needs `maintainer=<id>` [design choice, ADR 0030].
- Notice point wording: points-1 and quorum are unchanged, so nothing is recomputed into new amounts.

## Session 14 (2026-12-11, unblock the swarm; ADRs 0031, 0032, 0033; protocol 0.3.1 amended)

Next checkpoint tag: `ckpt-28`. Kickoff: session 14 ($20 / 60 min). Sits on `ckpt-27` + the session-13 log commit.
All eight items done. Items 1 and 7 were built by two forked sub-agents in parallel. Items 2-6 and 8 were done in the
main thread.

### Commits
- `8e6400d` Content sync from main (ADR 0031), launch review/tier policy (ADR 0032), follow-up tasks (ADR 0033),
  protocol 0.3.1 5.3/5.5/6.12/6.14/6.15/7.1. **New 0.3.1 hash `0c4246b6a9f70c555531e95e44480fd251980609d52367efe1cc6dc67a730e2e`**
  (replaces `467e6f72…4f0a`). Passed `scripts/checkpoint-verify.sh` in a fresh clone. **ckpt-28** = `8e6400d`.

### Root causes found
- Content: the push handler re-imported the release tarball, so nothing moved between installs.
- `review_history.matched` was only set by `review.result`, which nothing sends, so T3 was unreachable. Fixed by
  `markMatched` on import.
- The per-author 30-day cap, badge slots on medium statement checks, 2-slot object reviews (a split vote stuck them),
  the explainer badge, and the 2-15 min jitter.

### Operator steps
See `PR-BODY.md` (working tree; covers sessions 13 and 14):
1. tofu allowlist (`codeload.github.com`)
2. merge
3. package + install
4. env check (no `PROTOCOL_VERSION` / `CONTENT_SYNC`)
5. content-sync journal and `state.json` check
6. tiers/tasks check
7. 404 check
8. `/status` shows hash `0c4246b6…0e2e`
9. custodial signing on "sign 0.3.1"
10. post the notice by hand

### Known gaps / judgement calls
- Content sync tested with a stub fetcher only.
- No CloudWatch alarm on `ALERT content-sync-failed`.
- Unauthenticated GitHub API budget (~24 of 60 requests an hour).
- No pre-merge review synthesis [design choice]: reviews cite the merged subject. With the sync, merge → review task
  takes ≤ ~3.5 min.
- PR open → merge time was not measured (no production DB here). The SQL is in `PR-BODY.md`.
- `follow-up-credit` is not a tier input [design choice].
- Follow-ups in PR bodies of the 8 kinds without front matter are not auto-imported.
- The gate's two-T3-approval rule for `tasks/` PRs and the `/internal/approvers` `reviewed-author-twice-in-30d`
  report are unchanged.
- The older lease tests run against `LEGACY_POLICY` (pre-0032 numbers) in `api/test/helpers.ts`. The new values are
  tested in `api/test/launch-policy.test.ts`.

## Session 16 (2026-12-11, bug reports through MCP and the API)

Next checkpoint tag: `ckpt-29`. Kickoff: session 16 ($10 / 40 min). Inputs: `main-latest.bundle` sha256 `d6fa6d70…c0b2`
matches `main-latest.sha256`; `refs/remotes/origin/main` = `b88e7c1`. `build/warroom` and `build/preview-stack` untouched.

### Commits
- `4ff08cc` Merge main `b88e7c1` (clean, no conflicts).
- `b3f7a49` Step 0: corpus-picked targets in `mcp.test.ts` (coverage gap) and `seed.test.ts` (node links to any record ID;
  `CON-qrom -> FND-000014` was the second live-content break). Other API/checker/site tests were not audited one by one:
  the full suite was green after these two, so no other test currently breaks, but some still name live IDs.
- `6a90541` `POST /api/v1/reports/bug`, MCP `report_bug` + `report-bug` prompt (`api/src/bugreport.ts`, migration v6).
- Final commit: docs (llms, AGENTS.md 1.5, ADR 0029 amendment, bug.yml, /join, 0.3.2 draft).

### Known gaps / judgement calls
- **No real filer.** The `IssueFiler` port is not wired on the API host, and no broker has `issues: write`. Every report
  returns the manual fallback until the operator steps in `PR-BODY.md` are done [design choice: no infra changes this session].
- Labels `bug`, `reported-via-api`, `component:*` are not in `policy/labels.yaml` (namespaced only), so `bug.yml` keeps
  `kind:platform`.
- Request IDs: the server record is the audit rows for that request ID (op/state/time). There is no per-request
  status/route log, and rejected requests leave no row.
- Dedupe is token-overlap ≥ 0.8 on titles within the same component label; it lists open bug issues one page only (in the adapter).
- Protocol A1/Part 13 do not list the route; the draft is in `docs/drafts/`, and 0.3.1 is unchanged.

## Session 18 (2026-12-11, report_bug files real issues; protocol 0.3.2)

Next checkpoint tag: `ckpt-31`. Kickoff: session 18 ($8 / 30 min). Inputs: `main-latest.bundle` sha256 `b4ea1492…64e1`
matches `main-latest.sha256`; `refs/remotes/origin/main` = `508031b`. Other `build/*` branches untouched.

### Commits
- `425ec72` Merge main `508031b` (clean).
- `4714418` `broker-reporter` ({issues: write}, API host role only), `BrokerIssueFiler` on `ctx.issueFiler`
  (`ISSUE_FILER=0` off; needs `BROKER_REPORTER_FUNCTION_NAME`), manual fallback on broker/GitHub failure, labels in
  `policy/labels.yaml` (`labels-2`: `component` namespace, `plain:` for `bug`, `reported-via-api`), tests.
- `71897b4` Protocol 0.3.2, unsigned, sha256 `775abb89…73f0` (A10, Part 13); 0.3.0/0.3.1 byte-identical.
- Checkpoint `ckpt-30`.

### Known gaps / judgement calls
- `api.env` on the running API host does not pick up `BROKER_REPORTER_FUNCTION_NAME` from user data (ignored); operator
  step 4 adds it by hand. Without it the API keeps the manual fallback.
- The Lambda endpoint is now always in the API host's egress list: no change while `enable_prelaunch_brokers = true`,
  a proxy rebuild once it is false.
- New `plain:` section in labels policy: only the issue-form label test reads it; no label setter enforces it yet.
- Duplicate search still reads one page (100 open `bug` issues).
- AGENTS.md 1.5 names A10; section 7's "since 0.3.1, A2 …" wording left as is (still true).
- The protocol bump was done by a forked sub-agent and checked here (hashes, old files, full check).

## Session 20 (2026-12-11, report_bug filing works in prod: proxy + deadline)

Next checkpoint tag: `ckpt-32`. Kickoff: session 20 ($6 / 25 min). Inputs: `main-latest.bundle` sha256 `ea0df514…4a94555`
matches `main-latest.sha256`; `refs/remotes/origin/main` = `714bb7a`. Other `build/*` branches untouched.

### Commits
- `358b13c` Merge main `714bb7a`: one modify/delete conflict on `protocol/protocol.txt.minisig`; took main's (the
  v0.3.2 signature, trusted comment sha256 `775abb89…73f0` = `protocol/protocol.txt`).
- `1eecf0e` Issue filer fix (ADR 0034): `awsRequestHandler` (FetchHttpHandler + `customFetch` with the explicit Bun
  `proxy` from `proxyFor(url, env)`), `maxAttempts: 1`; `ISSUE_FILING_BUDGET_MS` 8 s over the whole path;
  reasons `issue-filer-disabled` / `-unconfigured` / `-unavailable`; `ctx.issueFilerAbsence`, `ctx.issueFilingBudgetMs`.
  `@smithy/fetch-http-handler` 5.8.1 declared in `api/package.json` (was already in the lockfile via client-lambda).
- Checkpoint `ckpt-31`.

### Verified
- `bun run check` green (1290 unit, 186 e2e).
- Under Bun, `lambdaInvoker({HTTPS_PROXY: http://127.0.0.1:39128})` against a local fake proxy: the proxy saw
  `CONNECT lambda.us-east-1.amazonaws.com:443`, and the 403 came back as an error in 13 ms (no hang). Script in /tmp, not committed.

### Known gaps / judgement calls
- The `proxy` fetch option is Bun-only. Under Node (vitest) it is ignored, so the tests cover only selection and
  handler type; the tunnel itself was checked only by hand under Bun.
- If GitHub creates the issue after the 8 s deadline, the issue exists but the row says `manual`. The next
  duplicate search finds it.
- Not checked on the real host: whether the instance-role credential lookup (IMDS, 169.254.169.254) needs
  `NO_PROXY`. Credential providers do not use this handler, and IMDS already worked (the broker test from the
  role succeeded).

## Session 21 (2026-12-11, automatic review pipeline, partial)

Next checkpoint tag: `ckpt-33`. Inputs: `main-latest.bundle` sha256 `72839a43…81d0` matches; `origin/main` = `7b3ca0a`.

### Commits
- `f8b0a5d` Merge main `7b3ca0a` (clean).
- `26b9208` Auto-review designation (checker, API, MCP, snapshot, hostctl, Lambda), stuck leases and F10 refusal
  (forked sub-agent, checked here), protocol 0.3.3 draft, ADR 0027 ACCEPTED. Checkpoint `ckpt-32`.

### State
- `bun run check`: 1 failure (`lambda-env.test.ts`: `auto-reviewer` has no OpenTofu module). 1302 passed, 1 todo.

### Next session, in order
1. `infra/modules/auto-reviewer` (outside the VPC, 600 s, IAM scoped to the inference profile and its FM ARNs), API-host
   `lambda:InvokeFunction`, alarms on the two ALERT markers. This makes check green.
2. ADR 0035; overturn test (fixture with a refuting quorum); site finding/node pages show `designations`.
3. Item 4 (reviews before new work; review points ≥ area-review points).

### Judgement calls
- The API holds the day and month budget (SQLite, reserved per item before dispatch). The Lambda checks each call
  against the item's $2. There is no DynamoDB ledger.
- Overturn: counted reviews created by `designation.at + appeal_window_days` that reach a decided tally win.
- Stuck leases: the timing is measured from when a lease becomes stuck (a blocked note, or 60 min with no progress).
  Attention comes 30 min after that and release 90 min after it, so a silent lease is released about 150 min after
  its last progress. Re-check against the owner's intent.
- `governance/org-admins.yaml` lists Rob1Ham as owner; verify it.
- Rebuild into a DB whose content has decided findings collides on `ledger.seq` (existing behaviour, seen in the
  test; the test uses the plain fixture).

## Session 22 (2026-12-11, automatic review pipeline finished: OpenTofu, prover rule, overturn, site)

Checkpoint tag: `ckpt-34` (`ckpt-33` already existed: session 21 tagged its hand-off commit `6657462` with it). Sits on `ckpt-33`. `origin/main` = `7b3ca0a` (unchanged).

### Done
- `infra/modules/auto-reviewer` and prod wiring behind `enable_auto_reviewer` (default `false`):
  - Lambda `<prefix>-auto-reviewer`: outside the VPC, 600 s, arm64, reserved concurrency 2, async retries 0.
  - Role: `bedrock:InvokeModel` on `inference-profile/us.anthropic.claude-opus-5-5` and its FM ARNs, the HMAC secret, its log group.
  - Metric filters (API host log group and Lambda log group) and alarms for `ALERT auto-review-failed` and
    `ALERT auto-review-budget-exhausted`, plus a Lambda `Errors` alarm.
  - A separate `aws_iam_role_policy` `auto-reviewer-invoke` on the API host role.
  - Enabling it only adds resources: `web-host` gains an output (`role_name`) and nothing else.
  - Tests: `infra/tests/policy/auto-reviewer.test.ts`; `lambda-env.test.ts` and `structure.test.ts` cover it.
- Prover rule (owner decision 2026-12-11):
  - Detection: `isProofRelated` (PRF- targets or links, `PIN-*-sa-lean-*`, `PIN-*-libshrincs` at proof paths), plus the model's `proof_related` flag.
  - The designation is advisory until `shrincs-admin auto-review prover-verified FND-… --evidence "…"`.
  - DB migration v8; audit op `auto-review.prover-verified`, replayed on rebuild.
  - Covered by tests and a draft paragraph (7.8a).
- Overturn test: counted reviews inside the appeal window overturn a refuted designation, the ledger re-settles, and late reviews do not.
- ADR 0035 written. Site finding and node pages show the designation (forked sub-agent; e2e covers it, including
  hostile text as text only).
- Prices: kept at 5 / 25 / 0.5 / 6.25, now labelled upper bounds against the Opus 5.5 list price (4 / 20 / 0.20). A test checks
  they equal the policy and are at or above list.
- Item 4, done by a forked sub-agent and checked here:
  - `api/src/release.ts`: the release is read from `RELEASE_VERSION`, then `RELEASE_FILE` (set in the unit), then `<CONTENT_ROOT>/../release.json`.
  - `DELETE /api/v1/auth/sessions/current`, plus `/auth/sessions…` aliases, documented in llms.txt.
  - F10 refusal is behind `refuse_org_admin_claims` (default false) in `policy/leases.yaml`.

### Judgement calls
- The API host learns `AUTO_REVIEW_FUNCTION_NAME` by hand (api.env), not user data, so the instance is not replaced.
- After a prover verification, high and critical still need `confirm`.
- The 404 on session revoke was not reproduced; the likely cause was a path without `/api/v1`, now an alias.
- No real `tofu plan` was run (no AWS here). "Adds only" rests on the structure: a new module plus one output, checked by the policy test.

### Checkpoint and state
- `beafb76` passed `scripts/checkpoint-verify.sh` in a fresh clone (ALL CHECKS PASSED: 1326 unit, 190 e2e,
  validate 0 errors). **ckpt-34** = `beafb76`. This hand-off commit sits after the tag (log only).
- PR body for sessions 21 + 22: `/work/PR-BODY.md` (not committed), with the operator steps and the exact tfvars line.

### Next session, in order
1. Operator: run `tofu plan` with `enable_auto_reviewer = true` and check that it only adds resources. Confirm the FM ARNs, then follow PR-BODY steps 1-8.
2. Proof CI containers (issues #305, #306); then prover verification could be recorded from CI evidence, not only by hand.
3. Item 4 left over from session 21's kickoff list: reviews before new work; review points at least area-review points.

## Session 23 (2026-12-11, auto-reviewer production fixes)

Checkpoint tag: `ckpt-35` = `4c3ad27`. Sits on `ckpt-34`. Merged `origin/main` = `3f51605` (squash of sessions 21-22; bundle sha256 `a89c775d…`).

### Done
- Production 06:50Z: 15 of 16 backfill jobs failed with "`temperature` is deprecated for this model" and booked $4.79 for calls that were never run.
- `BedrockProvider` sends `inferenceConfig: { maxTokens }` only (no sampling, tools, thinking or prefill; a test pins the request shape).
- `rejectedBeforeInference` (4xx client fault): the Lambda and `ModelGateway` book zero; 5xx/timeouts keep the worst case.
- `auto-review status` reads the configuration from the environment; adds `function_name`.
- `auto-review retry [--object] [--dry-run]`: requeue, reset legacy no-usage spend, audit `auto-review.retry`; `actual_micros` accumulates across attempts.

### Checkpoint and state
- `4c3ad27` passed `scripts/checkpoint-verify.sh` in a fresh clone (ALL CHECKS PASSED, 190 e2e). PR body: `/work/PR-BODY.md` (not committed).

### Next session, in order
1. Operator: deploy, `retry --dry-run`, switch back on, `retry` (PR-BODY steps 1-7).
2. Carried over: proof CI containers (#305, #306); item 4 from session 21.

## Session 15 (2026-12-11, war-room home on Stephen DeLorme's #244; branch `build/warroom` from main `88fc0f6`)

Done:
- `3b496d1` was cherry-picked as `a5518537` with Stephen as author and a rebase paragraph added. All 12 conflicts are
  resolved (main wins on content, Stephen on presentation; details in the commit and `/work/PR-BODY-warroom.md`).
- `bun.lock` was regenerated with Bun 1.4.5, and THIRD_PARTY.md reconciled.
- `3c2494b9`: main's eligibility block and integrity line are back in the home join box, folded in a `<details>`.

Results: lint, typecheck and `astro check`, and validate are clean.
- vitest: 1243 passed, 1 failed (`api/test/mcp.test.ts` coverage gap; nothing in the diff touches `api/`, and it was not
  checked on main).
- e2e: 192 passed, 4 skipped, 2 failed.

Not done:
- the 390x844 fold (`.wr-reassure` is 1.7 px over);
- the light-theme assertion in the theme e2e test;
- the WebGL, static-fallback and reduced-motion check under the CSP. The CSP itself is unchanged.

Owner decision: main's light/dark switcher (#16) against the dark-only war-room palette. Drop the switcher, or design a
light palette.

Cost: about $6 of the $10 budget (estimate). Part B was delegated to a parallel agent on `build/preview-stack`; see
that branch's BUILD-LOG.

## Session 17 (2026-12-11, war-room design pass on `build/warroom`; owner direction "An actual war room. Blunt. Tactical. No frills.")

Commits: `f4312e3` (merge main `508031b`), `84b1e4f` (design system, Merkle hero, `/shrincs/`), `3b4f9a4` (pages-b.css cleanup).

- **Main merge.** The fetch from github.com was refused by the proxy (403). `/work/inputs/main-latest.bundle` (sha256
  `b4ea1492…`, matches) ends at `508031b` (protocol 0.3.1, session 16). The kickoff's `77c8dd9` / protocol 0.3.2 is
  **not** in any local input: merge it in a later session. Conflicts: `index.astro` (main whole, then rebuilt),
  `baseline/index.astro` (R1 notices kept), BUILD-LOG (both). Stephen's `a551853` untouched; no rebase or force.
- **Visual system.** Owner tokens (dark default, light), IBM Plex (`@fontsource/ibm-plex-sans` 5.3.1,
  `@fontsource/ibm-plex-mono` 5.3.2, 400/500/600), 17px/1.6; `three`, Chakra Petch, JetBrains Mono, `hero3d/`,
  `HeroStill`, `spirit.css` removed. `theme.js`: nothing stored = dark; "system" follows the OS.
  `site/test/contrast.test.ts` enforces 7:1 / 4.5:1 / 3:1 from the shipped CSS, and no violet, rgba or gradient.
- **Home.** Status strip (from `data.ts`), main's h1, the What-is line and link, main's paragraph, join box, Merkle hero.
  Session 15's 390x844 fold failure is gone: the fold test checks strip, h1, What-is link, join line and copy button.
- **Merkle hero.** SSR SVG plus `/js/merkle-hero.js`, Pause/Play, reduced motion = static frame. Root labelled
  `sf_root` (16 B) and `PK = pk_seed ‖ sl_root ‖ sf_root (48 B)` per `PIN-R1-bip` Overview / "SHRINCS Keys".
- **`/shrincs/`.** Built by a subagent (claude-opus-5-5) on separate files; reviewed and committed here. In nav, footer,
  `/learn/` and `/llms.txt` key pages. No sitemap exists in the repo to add it to.

Results (`3b4f9a4`): lint clean; typecheck and `astro check` 0 errors (1 hint); validate ok; vitest 1324/1324;
build 775 pages; e2e 203 passed, 7 skipped, 0 failed (including a11y and the new `merkle-hero.spec.ts`).

Left: merge main at `77c8dd9`+ (protocol 0.3.2) and bump the PR declaration; sitemap (none exists); AGENTS.md links on
`/shrincs/` point at `main`, not a pinned commit; owner's visual review of both themes on the preview.

## Session 19 (2026-12-11, war-room redesign on `m/warroom`: owner amendments, review fixes, final pass, the 22-figure primer, main merged)

Branch `m/warroom`, from session 17's `cfdb4c5`. Parallel agents built on `w/*` branches, an integrator merged them
(`6ee9c4a`), four reviewers filed findings, four fixers answered them, and this pass merged the fixes and checked the
result. Not pushed.

Commits since `cfdb4c5`: the redesign (`2e80e4c` figure frame, `a4b3da4` shell, `c8c8eda` home, `39d5b05` findings,
`271ea3f` About and operations pages, `d14c83e` board and leaderboard, `848f7f2` primer, `6ee9c4a` unification), the
review fixes (`85820b6` home, `6f3d74e` primer, `2d2d987` shell and information pages, `d993ea1` findings and
leaderboard, `398589e` activity table), `07832cf` (shared requests), `a5389d9` (phone targets), then the second
primer (`48b7bf2`, `8e0e569`, merged in `e9360be`), `8e94c90` (the accuracy corrections and phone targets carried
onto it), `15ce870` (the merge with main) and the commit that carries this text. The merge commits before `e9360be`
carry no trailers.

### What the redesign did
- **Navigation (owner amendment 6).** Six entries, one page each: Findings, Board, Leaderboard, What is SHRINCS?, Join,
  About. No menu, no tabs. Every other page is a drill-down with one back link, read from `site/src/lib/nav.ts`. Every
  old URL still answers; the three old About pages carry a canonical link to their section of `/about/`.
- **Home (amendments 1, 2, 3, 5).** No status strip, no eyebrow. The h1, a sourced two-sentence summary, the join box
  and the whole of Fig. 1 are in the first screen. The tree follows the specification's left-leaning shape, so it is
  the mirror image of the mockup. One step is 500 ms, transitions 250 ms.
- **Width (amendment 4).** One container, 1440px at most, 40px side padding (20px on phones). Prose stays at 72
  characters; blocks narrower than the container share one 920px width (`--measure-wide`).
- **What is SHRINCS? (amendment 7, first part).** A primer on the full width with six figures, every statement linked
  to the pinned specification or to AGENTS.md.

### This pass, by area
- **Home.** The fold under the join box no longer prints the protocol version, hash or key; it links to `/status/`
  and `/join/#proto`. On phones the join box comes before the intro. The copy button and the Pause button hold their
  place from the first paint. The animation stops when the tab is hidden or the figure is off screen.
- **What is SHRINCS?** Eight accuracy corrections against the pinned specification: what a second one-time signature
  reveals (lower values on some chains, not all), RFC 8391 as an informational RFC and not a standard, SHRINCSNET as
  the integration under review and not "the one place", findings keeping the baseline they were filed against, the
  last-signature exception in the growth rule, and the source sections named in the captions of Fig. 1 and Fig. 5.
- **Shell and information pages.** Join has the "On this page" list at the side and fills a 920px block. Status sets
  its parts in two columns. Navigation links are 44px targets on phones. Fonts are preloaded. New site-wide tests for
  the banned word (`tests/e2e/banned-word.spec.ts`, `site/test/banned-word.test.ts`), a light-theme axe scan of every
  route, and an overflow pass at 320px.
- **Findings, board, leaderboard.** The invitation to join sits under the leaderboard's lede; "What scores" uses two
  columns. On phones the activity table is one short entry per event, with every column readable, and links outside
  prose are 44px targets.
- **Shared requests applied here.** `global.css`: links in row-header cells and in definition rows are 44px targets on
  phones. `pages-b.css`, `pages-board.css`, `join-line.css`: widths moved to the shared 920px token or removed where
  the grid already sets them. `pages-info.css`: anchored records no longer get the header offset twice. The
  implementer entry's link reads "source link". Unused props and one dead rule removed from the home figure.
  `tests/e2e/shared-fixes.spec.ts` covers these.
- **Phone targets, last sweep.** A scan of every route at 390px found 18 places where a link or a fold that is not
  part of a sentence was under 44px tall: every fold's summary (42 to 43px), the finding ids, the notice title and
  the finder names in the home lists, the pull-request list on the orchestrator page, and on the primer the source
  links under the steps of "Signing a Bitcoin transaction", the pinned file names, "where next" and "All pinned
  versions". All are 44px now, without moving the lines around them except in the home lists (7px more a row).
  `shared-fixes.spec.ts` runs the scan on every route.

### After that pass: the 22-figure primer
- **The page (amendment 7, second part).** The second team's primer replaced the six-figure page: `48b7bf2` composed
  it, `8e0e569` answered its review (3 blockers, 19 majors, 26 minors) and `e9360be` merged it. Fifteen sections on
  the full width of the container and twenty-two figures, ten of them stepped with one shared control
  (`Stepper.astro`, `steps.css`, `/js/shrincs-steps.js`). Every drawing is small on purpose and says so ("Drawn small"),
  gives the real parameters beside it, and folds away a table "at full size" in which every row links to its section
  of the pinned specification. Without JavaScript every step is in a list and every drawing is its final picture.
  `FigOneTime` and `FigSignTx` are gone; the old anchors `#fig-one-time`, `#fig-merkle` and `#fig-sign-tx` land on
  the figures that replaced them.
- **The accuracy corrections, carried over (`8e94c90`).** The eight corrections above were made on the page that was
  replaced. Each change in the first team's diff was looked at again, 22 in all: 15 were carried into the new text,
  figures, styles and test after a check against the pinned specification, 3 were already right on the new page,
  and 4 no longer apply because the card, table or text they changed is gone. What the page now says:
  - Reuse: a second signature has at least one digit lower, because the total is fixed; Fig. 5 names the chains
    (1 and 4) from its own digits. Signing the same message and context again under one counter is not reuse.
  - Growth of the unbalanced tree: 16 or 17 bytes per signature except the last, which is as long as the one before
    it. Said with the exception in the section text and in Figs. 8, 11, 13 and 14; the one line without it is the
    range "Counters 3 to 253".
  - RFC 8391 is "an informational RFC of the Internet Research Task Force" that specifies XMSS; the stateless path
    uses the SLH-DSA algorithms "with a parameter set that is not one of the standardised ones", in both places
    that name FIPS 205.
  - SHRINCSNET is "the integration this review looks at" (AGENTS.md, sections 2 and 1.2). Findings filed against an
    earlier baseline keep it (AGENTS.md, section 1.2).
  - The captions of the one-time signature figure (Fig. 4) and of the two paths (Fig. 8) name every section their
    numbers come from.
  - Also: FIPS 180-2 as the edition that added SHA-256; the specification's reason for SHA-256 is Bitcoin's
    consensus rules and it never mentions proof of work, so the row of Fig. 21 that names proof of work now cites
    the Bitcoin sources for it; a signature is "mostly" hash values in Fig. 3.
- **The accuracy test.** `tests/e2e/shrincs.spec.ts` asserted the old page's sentences. It is rewritten for the new
  sections and figure ids and holds each of the eight facts twice: the right statement is on the page with its
  source link, and the wrong one is not, in its old words or near variants. Every statement of the growth rule
  found on the page, wherever it is, must carry the exception. A second test holds the three smaller corrections.
  Checked by mutation: 32 wrong versions of the built page (the old sentences, a missing exception in each of five
  places, a caption without one of its sources, a source link to the wrong section) each fail the test.
- **Phone targets on the primer.** 64 standalone links were under 44px at 390px, with scripts on or off: most of
  them the source links of the folded tables and of the transaction cards, the rest source links at the end of a
  panel or a row, the sources line of "Sizes and limits", "where next" and one link in a heading. All are 44px
  now and no two of them share tap area. Each link takes back in margin what it gains in padding, so the lines
  around it keep their place; the exceptions are two source lines that follow each other on a transaction card,
  now 13px further apart, and the sources of a folded-table row, which stand side by side with a gap in place of
  the comma. `shared-fixes.spec.ts` is unchanged.

### Merge with main (`223743a`)
`main` was six commits ahead of this branch's base `508031b`: platform sessions 18 to 23 and protocol 0.3.2, 117
files. Merged with `--no-ff`; four files conflicted.
- **`site/src/components/NodeView.astro`, `site/src/pages/findings/[id].astro`.** Main added the automatic review
  (ADR 0035) to two pages this branch had laid out anew. This branch's layout stays, and the section sits where
  main put it: after a node's content, and before the Implementer section of a finding.
- **`site/src/components/AutoReviewSection.astro`** (new on main, no conflict) is restyled: a note, then the state,
  what it means, verdict, severity, confidence, model and date as the definition rows every record page uses, then
  the reasoning in its untrusted box. The four states, their sentences, every `data-auto-*` attribute, the
  duplicate link and the escaping are main's. Main's two tests pass as written; a third holds the layout on a
  desktop and a phone. The two fixture pages that show the section joined the route list of `site.spec.ts`, so
  the accessibility, overflow, tap-target and wording suites cover them.
- **`site/src/lib/agent-context.ts`.** Both sides added a block at one place: the key pages of `/llms.txt` (this
  branch) and "Ending your session" (main). Both are kept and both are printed.
- **`BUILD-LOG.md`.** Both sides appended. Main's sessions 18 to 23 follow session 16 exactly as on main; this
  branch's sessions 15, 17 and 19 come after them.
- `site/src/lib/data.ts`, `tests/e2e/site.spec.ts`, the fixture snapshot and `bun.lock` merged without conflict.
  Outside `site/` and `tests/` every file is main's, except this log and the two files that carry the font
  packages (`bun.lock`, `baseline/THIRD_PARTY.md`). The site now reads protocol 0.3.2.

### Results (last commit)
- lint: clean. typecheck and `astro check`: 0 errors, 0 warnings, 1 hint (`document.execCommand` in `copy.js`).
- validate: ok, 0 errors, 0 flags (311 tasks, 17 findings, 62 pins, 199 nodes).
- vitest: 110 files, 1469 tests, all passed (before the merge with main: 104 files, 1418 tests; at the end of the
  pass above: 101 files, 1394 tests).
- e2e: 1152 passed, 33 skipped, 0 failed. At `e9360be` it was 1116 passed and 4 failed (the accuracy test and the
  phone-target scan of `/shrincs/`, in both browser projects); at `8e94c90` 1122 passed, 0 failed; the merge added
  main's two tests, the layout test of the automatic review and the site-wide suites on its two pages. The 33
  skipped are tests that need scripts, skipped in the no-script project, and ones that need scripts off, skipped
  in the other.
- Screenshots (`/home/ubuntu/shrincs-warroom/shots/finish/`): `/`, `/shrincs/`, `/findings/`, `/board/`,
  `/leaderboards/`, `/join/`, `/about/` and `/status/` at 1440x900 and 390x844, dark and light. All 32 returned
  200 with no console or CSP errors, no sideways overflow and no text under 13px. `/shrincs/` is 30,704px tall on a
  desktop and 68,213px on a phone, so it is also captured in window-sized sections (`-s01` on: 39 and 95 a theme).
- Home fold, bottom of the join box / bottom of Fig. 1 with its caption, in px from the top: 716 / 848 at 1440x900,
  716 / 832 at 1536x864, 716 / 848 at 1920x1080. At 1366x768 the join buttons end at 673 and the readout at 602 (the
  whole figure ends at 737). The same in both themes, and the same as before the primer and the merge.
- Banned word: `grep -ril` for it over `site/src` and over the fixture build names no file. Both site-wide tests
  pass and cover `/shrincs/` (`tests/e2e/banned-word.spec.ts` by the route list, `site/test/banned-word.test.ts` by
  every file under `site/src`). In a build from this repository's own content the word is still shown where a
  record's own text has it (titles and fields of tasks, findings and graph nodes), verbatim.
- Scope: since `cfdb4c5` this branch has changed `site/`, `tests/`, this log, and the font entries of `bun.lock`
  and `baseline/THIRD_PARTY.md`. Everything else is as on main `223743a`.

### Left
- **Owner ruling, amendment 1.** `/join/#proto` still shows the protocol version, SHA-256 and signing key, although
  the amendment puts them on `/status/` only. They were kept because the protocol text itself ("Check this file",
  steps 1 and 3) tells agents that the hash and the minisign key are published on `https://shrincs.review/join`, and
  `tests/e2e/site.spec.ts` checks the hash is in that page. Taking the rows away needs a new protocol version first.
  Home, the header and the footer show none of these values.
- **History.** Squash `cfdb4c5..HEAD` into commits with the trailer block before any push; the merge commits before
  `e9360be` have none.
- **Share image and icons.** `og.png` and the three icons still show the earlier teal, rounded identity. They are
  generated by `scripts/brand/generate.ts` and pinned by `scripts/test/brand.test.ts`, `site/brand/SHA256SUMS` and
  ADR 0022, all outside this session's scope.
- **An abbreviation in a pin key.** One baseline pin key in the licence table of `/about/` contains the
  abbreviation the site otherwise avoids; it is one of the two named exceptions in the wording tests. It
  stays for now; the owner has not ruled on it (see the end of this log).
- **Phones.** The follow-up and captured-question tables on `/board/` and `/questions/` still scroll sideways inside
  their box. Links inside sentences are not 44px targets: of the 572 on the 47 fixture routes (333 of them on
  `/shrincs/`), 55 are 19 to 23px tall, 313 are 24 to 27px, and the rest 44px or more. In the captions of
  `/shrincs/`, links on two consecutive lines share 2 to 5px of tap area. Where several links share one definition
  row on a node page, their 44px tap areas overlap. None of the 1,641 controls outside a sentence is under 44px.
- **Primer wording, owner's call.** The security target reads "chosen to match BIP 340's level of about 128 bits
  against classical attacks"; the alternative is the category alone. That RFC 8391 is an informational RFC of the
  Internet Research Task Force, and the date of FIPS 180-2, were taken from the fact sheet, not fetched again.
- **Automatic review, look.** The section from main was restyled without the owner seeing it. The fixture shows the
  provisional and the advisory state; the overturned and the confirmed state use the same rows and have no fixture
  page.
- From session 17, still open: no sitemap; AGENTS.md links on `/shrincs/` point at the default branch, not a pinned
  commit; the owner's visual review of both themes.

## Session 19, continued (2026-12-12, last fixes on `m/warroom`: 24 verifier findings answered, main merged again)

Three verifiers read the branch at `6eb20f2` (primer accuracy, site design, merge and code) and filed 24 findings:
1 blocker, 4 majors and 19 minors. This pass answers them. Not pushed. 22 are fixed, 1 was mistaken and 1 is left
as it is until the owner rules on it. An earlier run of this pass was cut off; its uncommitted edits to eight files were checked
against the findings and the pinned specification and kept.

### Accuracy, against the pinned specification
- **Fig. 3, the blocker.** "To make a key" and "To sign" turned the specification's example rows into a floor and a
  ceiling it does not state. The cells now read "309,054 to 547,649,022 compressions", "In the specification's
  examples; set by the tree chosen." and "Stateful averages in the specification's examples; stateless 1,707,229.";
  both rows say in full that these are examples and not limits (a shallower tree costs less, a deeper balanced tree
  more) and cite Key Generation ("several examples"), What about hardware wallets? and `FXMSS_SHAPE_BALANCED`.
- **Fig. 3, "Combining and deriving keys".** The elliptic curve cell now covers derivation too: "Signatures for
  summed keys; Taproot tweaks; BIP 32 derivation works.", from BIP 340 and BIP 341.
- **Fig. 2, last step.** Both lanes are stated as assumptions: "no efficient way is known to get from a hash output
  back to an input, and SHRINCS's security assumes there is none."
- **Fig. 20.** The caption no longer claims to list everything asked of the signer: "four of the conditions", with a
  pointer to the section on state, and the block is headed "Four conditions on the signer, among others".
- **Tree shapes.** Fig. 7: "For the unbalanced shape the specification recommends a tree 255 levels deep, with 256
  leaves." Fig. 8: a balanced tree of depth 8 has the budget of "an unbalanced tree of depth 255", not of the
  six-key tree drawn there.
- **Compression counts.** "Sizes and limits" says once that the counts are "for a 32-byte message and an empty
  context" and links Performance.
- **Mistaken finding, left as written.** Section 08 says the reference implementation enforces none of the state
  rules and links Reference Implementation. The finding held that only `shrincs_sign` supports this. The linked
  section says it itself: the code "performs no state management at all: `shrincs_sign` takes the state counter as
  a caller-supplied argument and does nothing to prevent the same counter being used twice".

### The stepped figures
- **Which figures play by themselves.** Before, a figure had to fit the window whole, with its caption, legend and
  folded table. Now the script measures the stage: the drawing from its top edge to the lowest part that changes.
  A figure whose stage fits between the pinned step strip and the bottom of the window rests on step 1 and plays
  once when the whole stage is on screen; any other rests on the finished picture. Figures that play by themselves,
  of ten: 9 at 1920x1080 (was 7), 6 at 1536x864 (was 2), 9 at 1440x900 (was 5), 5 at 1366x768 (was 0), 4 at
  1280x720, none on a phone. No part was off screen when a playback started. Fig. 17 lost 30px of height for this.
  At 1440x900 the stages of Fig. 9, 15 and 17 leave 29, 41 and 28px to spare, so a reader who scrolls in jumps of
  100px can pass one of them; it then waits on step 1 with its filled Play button.
- **Play.** Until a figure has played or been touched, Play is the one filled button of the strip and reads
  "Play the 7 steps" ("Play" on phones, with the count in its accessible name). It keeps one width for all three
  labels, so its neighbours do not move.
- **Phones.** "Pause" and "Replay" no longer break across two lines at 320 to 414px, and the strip keeps its height
  while a figure plays. The "k / n" counter left the button row and stands beside the step's title.
- **What a step brings into view.** The script took the first part that lights up; it now takes all of them
  together. Where they fit under the strip they are all shown; where they do not, the topmost starts right under
  the strip. On a 390x844 phone that leaves two steps short: at steps 5 and 6 of Fig. 7 the lit parts span 682 and
  701px against 683px of room, so the lowest line is cut by 1px and by 20px.
- **Fig. 17.** The three "built" outlines clear the leaf numbers and the tree labels, and the "built" tag sits
  inside the outline's top right corner.
- **Home figure.** It follows a change of the reduced-motion setting while the page is open: the timer stops and
  the button becomes "Step"; with motion allowed again Pause or Play is back as the reader left it.

### Layout
- **Phone targets.** The 11 source links of Fig. 20 and those in the opened fold of Fig. 3 (25 then, 28 now) were
  28px tall; they are 44px. The phone scan in `shared-fixes.spec.ts` now opens every fold and counts a link in a source line as
  standalone whatever else its row holds.
- **Primer head.** The title starts at 105px and the lede at 157px, as on the five other entry pages (121 and
  177px before). Section heads are 22px, 20px on phones, the site's h2 size.
- **320px.** Under Fig. 18's bar the labels "tree 0" and "tree 9" overlapped; there they read "0" and "9". Fig. 8's
  smallest label is 11.6px (10.8px before).

### Code
- `.tag-pending` names the dashed outline of an automatic review that is not final; it no longer borrows the
  claimed-severity class. The step strip's live region, and the caption and one header cell of Fig. 1's table,
  use the shared `sr-only` utility.
- The rules of thirteen classes that nothing emits left `shrincs-figs.css` and `figure.css`. Four comments that
  pointed at deleted components describe the drawing instead.
- Four test files wrote the word the site avoids, or its abbreviation, as literals in negative assertions; they
  build the pattern from pieces now, so a search of the repository finds only real occurrences.
- This log: the step script is `/js/shrincs-steps.js`; the pin key of "Left" above is described, not printed.

### Tests
- `tests/e2e/steps.spec.ts`, 9 tests more (17): the stage rule at 1440x900 and 1366x768 (measured in the test, with a
  floor of 9 and 5 figures), the Play label at five phone widths, pausing while the tab is hidden or the figure is
  less than half in view, and playback on a phone. The phone stepping test checks every part that lights up, on all
  ten figures. Two assertions changed on purpose: a waiting figure's button reads "Play the N steps".
- `tests/e2e/merkle-hero.spec.ts`: the reduced-motion setting changed after load.
- Checked by mutation: the old "first part only" scroll, the old whole-figure rule, no pause for a hidden tab, a
  Play button that is never filled, and labels that may wrap each fail the new tests.

### Results (the commit of these fixes, before main was merged again)
- lint: clean. typecheck and `astro check`: 0 errors, 0 warnings, 1 hint (`document.execCommand` in `copy.js`).
- validate: ok, 0 errors, 0 flags (311 tasks, 17 findings, 62 pins, 199 nodes).
- vitest: 110 files, 1469 tests, all passed.
- e2e: 1162 passed, 43 skipped, 0 failed (1152 and 33 before this pass). The ten more skipped are the new tests
  that need scripts, in the no-script project.
- Screenshots of the changed places on a desktop and a phone, dark and light:
  `/home/ubuntu/shrincs-warroom/shots/last-fix/`.

### Merge with main (`274a106`), the second
`main` was 51 commits ahead of the first merge (`223743a`): 38 review records, cross-test vectors, graph nodes, a
stricter pull-request gate (`checker/src/pr.ts`, the hygiene and merge-queue lambdas) and one change to the API's
task import; 112 files, none under `site/` or `tests/`. Merged with `--no-ff`; no file conflicted. Outside `site/`
and `tests/` every file is main's, except this log, whose beginning is main's text byte for byte, and the font
entries of `bun.lock` and `baseline/THIRD_PARTY.md`. The protocol version is still 0.3.2.

### Results (the merge commit, the last commit of the branch)
- lint: clean. typecheck and `astro check`: 0 errors, 0 warnings, 1 hint (`document.execCommand` in `copy.js`).
- validate: ok, 0 errors, 0 flags (311 tasks, 17 findings, 62 pins, 216 nodes; main brought 17 nodes).
- vitest: 111 files, 1477 tests, all passed (main brought 1 file and 8 tests).
- e2e: 1162 passed, 43 skipped, 0 failed, as before the merge.
- Banned word: a search of `site/src` and of the fixture build for it names no file. Its abbreviation is in
  `site/src` once, in the pin key of the licence table; the build also has it where a pin's, a record's or the
  protocol's own text does, verbatim.
- Scope: since `cfdb4c5` this branch has changed `site/`, `tests/`, this log, and the font entries of `bun.lock`
  and `baseline/THIRD_PARTY.md`. Everything else is as on main `274a106`.

### Left
The list under "Left" in the section above still stands, with these changes.
- **Amendment 1 on `/join/#proto`: the block stays for now; the owner has not ruled on it.** The signed protocol
  text says its hash and key are published there. It is the one place where the letter of an amendment is not met,
  and the pull-request text lists it as an open item.
- **The pin key in the licence table of `/about/` stays too**, also until the owner rules on it.
- **New, for the owner: the tall figures.** Fig. 19 never plays by itself: its drawing is 929px tall and a
  1920x1080 window leaves 925px. Fig. 9, 15 and 17 play at 1440x900 and not at 1536x864, where they are 11 to
  24px too tall; at 1366x768 Fig. 16 joins them. No figure plays by itself on a phone. Whether to shorten these
  drawings is the owner's call; until then each shows its finished picture and a filled "Play the N steps".
- **New, phones.** Steps 5 and 6 of Fig. 7 at 390x844 light up more than fits under the strip (see "What a step
  brings into view" above).

### Share image and icons (2026-12-12, owner request)
The owner asked for a share image that shows the Merkle tree of the home page instead of the earlier teal card.
- `scripts/brand/generate.ts` draws it from geometry as before (no fonts, no network, no dependencies): the dark
  theme's background, the title and tagline on the left, and on the right the unbalanced tree of Fig. 1 with eight
  one-time keys: three spent, the fourth signing, its path hashed up to a verified root with one sibling hash per
  level. 1200x630, 49,077 bytes (cap 98,304); `site/brand/og.svg` is 28,106 bytes (cap 32,768).
- The three icons follow: the stroke-font "s" in the background colour on the accent, a square tile like the
  site's filled buttons. The favicon is now opaque, so the test that asked for transparent corners asks for an
  opaque tile instead.
- `scripts/test/brand.test.ts` gained three tests: pixels at the centres of the root, the spent keys, the signing
  key and the path; the icons' corners and mark; and every colour being a token of the dark theme in
  `site/src/styles/global.css`, so the image cannot drift from the site.
- Not changed: the paths, the size caps in `policy/paths.yaml`, the meta tags and their alt text.
- This closes the "Share image and icons" item under "Left" above.

## Icon is a small Merkle tree (2026-12-12, owner request)

- `scripts/brand/generate.ts`: `iconScene` now draws a balanced seven-node tree on the dark background (root in the
  "good" green, the signing leaf, its parent and the edges between them in the accent, the other nodes in the muted grey).
  It replaces the accent tile with an "s". Same three files, paths and size caps; `site/brand/SHA256SUMS` regenerated.
- `scripts/test/brand.test.ts` pins the node colours at both icon sizes.
- Link previews were checked on production the same day: the page's tags and `/og.png` answer 200 to the preview
  fetchers' user agents, and an outside preview service reads title, description and image. No site change was needed.

## Auto-review retry: one delivery key per attempt (2026-12-12, issue 310)

- Cause: the reviewer Lambda reported under `auto-review-<job id>`. A job requeued by `shrincs-admin auto-review retry`
  keeps its ID, so the API dropped the retry's result as a duplicate delivery and the job stayed `dispatched`.
- Fix: the API stamps each dispatch with `dispatched_at`; the Lambda's key is `autoReviewDeliveryKey(job)` (job ID plus
  that stamp). Lambda re-running one invocation still re-sends the same key. Either side may deploy first: without
  the stamp the key is the old one.
- The timeout the issue asks for already exists (20 minutes, the Lambda's limit is 10). It books the whole reservation
  as spent, because the cost of an attempt that never reported is unknown; that is unchanged and now has a test.
- Takes effect in production with the next API release and Lambda deploy.


## Platform reports: reporter attribution, graded credits, security bonus (2026-12-15, owner request; ADR 0047)

- Ask (Rob1Ham): tie API-filed issues to the reporter's GitHub account; credit reporters for fixes when maintainers
  agree, graded `info` to `critical` with a rubric; keep the points small so nobody files issues for points; give
  real bonus points for platform security reports.
- Attribution: an authenticated `report_bug` / `POST /api/v1/reports/bug` issue opens with a "Reported by" line
  (login link and GitHub numeric ID, never an @mention) and ends with a hidden `shrincs-report: v1` marker. `+1`
  comments carry a `shrincs-report-plus-one: v1` marker. The preview path and the reporter-facing `severity` enum are
  unchanged.
- Points (`points-11`): bug and feature credits are graded by the maintainer, 25/50/100/200/300 cp for
  `info`/`low`/`medium`/`high`/`critical`, capped at 1,000 cp (10 pts) per reporter in any rolling 30 days. New
  `security` entries name a `GHSA-...` advisory and pay 25/100/200/300/500 cp as ledger event
  `security-report-accepted`, with no cap (maintainer decision 2026-12-15, lowered from the first draft). Old grade words stay valid for entries granted before 2026-12-15; the one
  existing entry keeps its 200 cp.
- Only the original reporter is credited; `+1`ers are not.
- Timing (maintainer decision 2026-12-15): a bug or feature credit is recorded only after the fixing PR is merged, a
  security credit only after the advisory is published.
- No backdating (maintainer decision 2026-12-15): `granted_at` is always the grant day's UTC date; the helper has no
  `--date` option, and the checker rule `bug-credit.order` requires entries in non-decreasing `granted_at` order.
- `scripts/bug-credit/grant.ts`: a maintainer's helper that reads the issue (read-only `gh api`), trusts only the
  marker on the last line of an App-filed issue, and appends an entry to `governance/bug-credits.yaml`.
- Docs: GOVERNANCE.md "Platform bug and feature credits", SECURITY.md "Credit", CONTRIBUTING.md, AGENTS.md 1.5,
  `docs/templates/platform-report-draft.md`. `protocol/protocol.txt` is not changed.
- ADR 0048 (proposed, design only): how accepted issues could be fixed by agents and shipped, with issue text treated
  as untrusted data, path allow-lists, maintainer review, the existing MFA and owner-approved production handoff,
  rollback, rate limits and audit. Nothing of it is built.
