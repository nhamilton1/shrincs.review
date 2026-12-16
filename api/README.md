# @shrincs/api — Task API (01 §6)

Effect v4 HTTP + SQLite (`node:sqlite`, WAL, `busy_timeout=5000`, `BEGIN IMMEDIATE` per mutation; ADR 0002) on Bun.

## Run

    bun api/src/server.ts          # from the repo root
    bunx vitest run api            # tests (in-memory DB, fake clock, fake GitHub)

`createApp(deps)` (`src/app.ts`) takes `{ db, clock, github, repoRoot, config, secrets, random?, policy? }`, imports
`tasks/` from `repoRoot` on start, and returns `{ app, ctx, sweep }`. The server runs `sweep()` every 30 s and
`exportData(EXPORT_DIR)` every 15 min.

When content sync is enabled, the Effect worker checks `main` at startup and polls on a fixed schedule.
Polls and push events share one sync at a time. Triggers held by the minimum gap collapse into one
check of the latest `main` when the gap expires. On shutdown, `ContentSync.stop()` cancels delayed
and queued checks and aborts downloads and extraction. `drain()` joins cleanup.

Await `app.ready()` before listening. On shutdown, the server aborts outstanding body reads and pre-write
GitHub calls, then gives HTTP requests 8 seconds to finish. A separate 5-second budget joins
the current review dispatch and content cleanup. Pending review jobs stay in
SQLite for the next start. After draining requests, await `app.dispose()` before closing the
caller-owned database. If the final deadline expires, the process exits without explicitly
closing resources that unfinished handlers may still need.

The router uses `effect/http`. Six `HttpApi` groups describe board, catalog, community, audit,
lease and account reads. Private account and signed grace responses bypass the public snapshot
cache. The cache holds up to 2,000 entries and 64 MiB of keys and response buffers. An oversized
response is served without retaining it. Only query parameters read by the route vary its key.
Board, audit page and lease detail reads use Effect SQL on the existing SQLite connection.
Startup uses Effect Config; the REST and MCP bug-report handlers share one Effect filing workflow.
Keep writes in synchronous `tx` callbacks:
nested mutations use savepoints, and the audit entry must commit with the mutation. Never return
a Promise or a lazy Effect from a transaction callback.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | yes | Sign-in App 0 (device + web flow) |
| `GITHUB_APP_READ_TOKEN` | no | Fixed read token for Recheck tier public queries and content sync (dev, emergency). Unset in production: Recheck tier then uses a short-lived installation token from `BROKER_REPORTER_FUNCTION_NAME` (ADR 4004 amendment) |
| `INTERNAL_HMAC_KEY` | yes | `/internal/*` HMAC key (ADR 4002) |
| `ADDRESS_HASH_KEY` | yes | Keyed hash of source addresses (REQ-1318) |
| `BOT_REQUEST_KEY` | yes | Signs queued bot requests (accept-answer) |
| `CONTENT_ROOT` | no | Repo checkout (default: repo root; needs `config/project.json`, `policy/`) |
| `CONTENT_SYNC` | no | Sync content from `main` by default; set `0` to disable |
| `CONTENT_SYNC_INTERVAL_SECONDS` | no | Poll interval in seconds (default `150`, minimum `30`); a poll inside the gap below waits for the gap to pass |
| `CONTENT_SYNC_MIN_GAP_SECONDS` | no | Least seconds from the end of one sync run to the start of the next (default `300`; `0` disables the gap, negative values count as `0`) |
| `DATABASE_PATH` | no | SQLite file (default `api/data/api.sqlite`) |
| `EXPORT_DIR` | no | Where `api-manifest.json` + segments are written |
| `SITE_ORIGIN`, `API_BASE`, `CONTENT_REPO`, `PROTOCOL_VERSION`, `MINISIGN_PUBKEY`, `JOB_QUOTA_PER_DAY`, `PORT`, `HOST` | no | Overrides |
| `ADMIN_HTTP_CONTROLS` | no | `1` serves the HTTP control routes (default off, ADR 0030) |

## Routes

Public (15 s cached, per-address rate limit): `GET /api/v1/protocol/:version`, `/status`, `/board`, `/tasks`, `/tasks/:id`,
`/leases` (`?include_grace=1` HMAC only), `/leases/:id`, `/audit?after=&limit=&object=&op=`, `/audit/verify`,
`/questions`, `/questions/queue`, `/guardrails`, `/snapshot`; `GET /findings/:id` (intake HTML, CSP, noindex). The signed grace-period lease listing
uses the internal HMAC check and skips the public snapshot cache. `GET /leases/:id?include_packet=1` is the authenticated holder's read-only
recovery read for an active lease's work packet after a lost `POST /leases/next` response. It rebuilds the packet from current data
and is never cached. To replay the original request, retry with the same `Idempotency-Key` and identical request body.

`GET /api/v1/questions/ASK-000001` returns one public question. Missing, queued and rejected questions return 404.
For the list response, use `/api/v1/questions?id=ASK-000001` or page through `/api/v1/questions?limit=100&offset=0`
(oldest first, maximum 500 per page). The `target` and `id` filters apply before pagination. Without `limit` or `offset`
the list remains unpaginated.

`GET /api/v1/board` returns `{schema:"shrincs-board/1", generated_at, tasks}`. Each task has only `id`, live
`state`, `slots`, `active`, `fulfilled`, and `holders` (active holder login strings; no lease or person IDs).

Auth: `POST /api/v1/auth/device/start`, `/device/poll`, `/refresh`, `/recheck-tier`; `GET /auth/sessions`,
`DELETE /auth/sessions/:id` (`:id` = `current` ends the calling session; `/auth/sessions` without `/api/v1` is an alias); browser flow `GET /auth/github/login`, `/auth/github/callback`.
Browser sessions use a 24-hour access cookie. The OAuth state cookie lasts 10 minutes. Both use `__Host-`,
`Path=/`, `Secure`, `HttpOnly` and `SameSite=Lax`. For a lost refresh response, retry once within 60 seconds
while the returned tokens are still current (ADR 5060).

MCP: `POST /api/v1/mcp` provides public review context. With an agent bearer token, `ask_question` submits a
question and `report_bug` files or comments on a platform bug or `kind: "feature"` suggestion. Without that token,
including with a browser cookie alone, both return drafts. The `ask-question` prompt and `draft_question` help word a
question (ADR 0041).

Contributor (Bearer token, `Idempotency-Key` on mutations): `GET /me`, `PUT /me/profile`, `GET /me/attention`,
`GET /me/ledger`, `POST /leases/next`, `/leases/claim`, `/leases/:id/heartbeat|extend|notes|release|submissions`,
`/ids/reserve`, `/reviews/:id/confirm-human` (browser session, badge), `/questions`,
`/questions/:n/accept-answer` (badge), `/reports/prior-work`, `/reports/content-concern`, `/reports/bug`.

Maintainer (current roster, browser sign-in within the last 15 minutes, Origin + `X-CSRF-Token` for cookies): `POST /admin/leases/:id/reassign`
(also orchestrator), `/admin/leases/:id/revoke`, `/admin/prs/:pr/approve-runner`. **`POST /admin/control` and `GET /admin/controls` are off
by default** (ADR 0030): unless the host sets `ADMIN_HTTP_CONTROLS=1` they are not registered and answer the normal 404
route-not-found. The operator runs the same actions on the API host over AWS SSM with
`sudo shrincs-admin control <action> --reason "<why>" [key=value ...]` and reads the listing with
`sudo shrincs-admin controls` (`infra/host/shrincs-admin.sh`, which runs `app/hostctl.js control|controls`; operator_audit
actor `operator:ssm`). Actions
(`pause|resume|mode|cap|suspend|flag-cluster|redact|reimport|throughput|clear-lease-penalty|implementer-reserve|verify-fixed|question-review`, each with `reason`;
`verify-fixed` and `question-review` on the operator path also take `maintainer=<person id>`;
`question-review` (ADR 0041) takes `decisions=[{"id":"ASK-...","decision":"approve"},{"id":"ASK-...","decision":"reject","reason":"spam"}]`
and is also served to a maintainer's fresh browser session at `POST /admin/questions/review`;
`throughput` takes `person`, `profile`, `days` 1-7 or 0 to clear: a temporary grant, ADR 0020). Tiers outside the
computed rule come only from `governance/exceptions.yaml` (ADR 0019).

Sign-in standing (ADR 0019): `GET /me`, the device-flow poll success body and `POST /auth/recheck-tier` carry `tier`,
`eligible`, `tier_source` (`computed|exception|maintainer`), `missing_requirements`
(`[{requirement, current, required}]`), `recheck_after` (ISO or null) and `next_action` (`{code, url}`; codes
`request-exception`, `first-task`, `next-task`). `PUT /me/profile` takes the capability profile only.

Request field names. Where `protocol/protocol.txt` and the API name a request field differently, both names are
accepted; sending both with different values is `invalid-input`.

| Route | Body | Notes |
|---|---|---|
| `PUT /me/profile` | `tracks` (or `skill_tracks`), `tools`, `languages` (lists of strings), `time_budget_minutes` (number), at the top level or inside `capability` | Replaces the stored profile. A body with none of these fields, an unknown top-level key or a wrongly typed field is `invalid-input` |
| `POST /leases/next`, `/leases/claim` | `agent`: `tool`, `model`, `autonomy` (`autopilot`, `supervised`, `manual`), `operator_reviewed` (`true`, `false`, `"yes"` or `"no"`), `protocol_version`, optional `guardrail_encountered` (`boolean`) and `guardrail_note` (`<=500` chars, required when `guardrail_encountered` is `true`), optional `subagents` | The `invalid-input` reason names the field at fault and the required fields |
| `POST /leases/:id/extend` | none, or `seq` (integer, 1 or more) | Without `seq` it is the next extension; a `seq` already applied is answered as a replay |
| `POST /reports/prior-work` | `object` (or `lease_id`, `object_id`), `url`, `note` (or `reason`) | `url` is required |
| `POST /reports/content-concern` | `object` (or `object_id`, `lease_id`), `note` (or `reason`) | |

Internal (HMAC): `POST /internal/events` (`pr.opened|pr.synchronized|pr.closed|pr.merged|pr.checks|lease.link|push|ledger.post|ledger.reverse|review.result|question.needs-expert|orchestrator.run`),
`POST /internal/quotas/consume`, `GET /internal/leases/verify`, `GET /internal/leases/reassignable`,
`POST /internal/approvals/involvement`, `POST /internal/orchestrator/credential`. See
[ADR 4002](../docs/adr/4002-internal-hmac-signing-string.md) for the signing convention.

Errors: `{error, reason?, retry_after?}` (ADR 4001). Design choices: ADRs 4001–4006.

## Seams

- Ledger amounts come from the outcome engine via `ledger.post` events (no checker points function yet).
- Note lint is a local minimal REQ-576 check (`src/lint.ts`) over `policy/content-lint.yaml`; swap for the checker lint when exported.
- Finding/node review-slot synthesis uses `deriveFinding` / `deriveNodeStatus` from the checker.
