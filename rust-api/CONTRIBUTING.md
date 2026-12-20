# Working on the Task API

[README.md](README.md) says how to build, run and test it, and how a recorded answer is changed.

## Layout

| Module | What it gives you |
|---|---|
| `context` | `App` (the process), `Ctx` (one request: `ctx.db`, `ctx.policy`, `ctx.governance`, `ctx.repo`, `ctx.now()`, `ctx.random_token()`, `ctx.call()`) |
| `app` | Routes, lanes, rate limits, the 15 s cache, `require_auth`, `optional_person` |
| `http_*` | One table of routes (`ROUTES`) per file, with their handlers |
| `http_boundary` | `TaskRequest`, `Reply`, body limits, headers, path decoding |
| `mutation_boundary` | Roles, CSRF, idempotency, for every `mutation(...)` route |
| `server`, `turns`, `latch` | Connections, threads, who writes next, waiting without a thread, shutdown |
| `db`, `migrations` | Queries, `row!`, `Args` for `IN (...)`, `tx`; the schema |
| `tasks`, `leases`, `window`, `replenish`, `settle` | Import of the content, tasks and their state, leases and dispatch, the ledger |
| `auth`, `people`, `throughput`, `onboarding` | Sign-in, sessions, tiers, limits |
| `ops`, `internal`, `pr_reconcile`, `autoreview`, `mirror_feedback` | Events of the gate and the Lambdas, administration, automatic review |
| `snapshot`, `board`, `live_status`, `task_catalog`, `ledger_reads`, `research` | What is read |
| `snapshot_build`, `lease_totals` | The same snapshot as `snapshot::build_snapshot`, written as bytes on several threads, and what it counts about all leases. **A change of `build_snapshot`, or of what it calls, goes into both:** `tests/snapshot.rs` compares them after random changes |
| `mcp/*` | The tools over MCP, with the index of all records |
| `links`, `prepared` | Answered tasks and the knowledge atlas, kept ready. Debug builds compare the first with the tables |
| `contentsync`, `github`, `aws`, `issuefiler` | The outside |
| `checker/*` | The rules, as in `checker/src` |
| `js`, `checker::yaml`, `checker::text` | Strings, numbers, dates, patterns, YAML and sorting as JavaScript has them |

## Rules for the code

- **Handlers are plain synchronous functions.** There is one writer and many readers. A request of `Lane::Write` holds the writer from start to end, so what it does between two outbound calls is atomic.
- **Choose the lane by what the code can write.** Authenticating can apply an exception, and `throughput` can write an audit entry. `Lane::Try` is for a read that writes only in rare cases: it runs on a reader and starts over on the writer when it tries to write. Call `ctx.db.about_to_write()?` before changing something in memory that goes with a write. A wrong `Lane::Read` fails with "attempt to write a readonly database".
- **Outbound calls go through `ctx.call(dep, function, args)`.** The writer is released during the call. A call inside `tx` is an error.
- **Transactions:** `tx` is `BEGIN IMMEDIATE`, nested ones are savepoints.
- **Every change of state writes an audit entry** (`append_audit`). The tables can be rebuilt from the audit log and the content; `rebuild_from_audit` in `snapshot.rs` must know your entry.
- **Content is replaced, not changed.** Load it through `ctx.app.loader`, put it in force with `ctx.replace_content(...)`, and go on with the context that returns.
- **Errors:** `Error::Api` is an answer for the caller, with its category and reason. `Error::Internal` becomes a 503 without details. Its text goes to the log, so put no text of contributors into it.
- **JSON is text that people hash and compare.** Keys stay in the order of insertion: use `shift_remove`, not `remove`. Use `js::stringify`. Use `IndexMap` and `IndexSet` where the order can be seen.
- **Lengths and cuts count UTF-16 units** (`js::len`, `js::slice`), as the site and the checker do. A cut can leave half of an emoji: `src/js.rs` says how strings hold it. Read bytes with `js::from_utf8`, send text with `Reply` or `js::Utf8`, and use `db::Params` and `db::Row`, not those of rusqlite.
- **Patterns of the policy** are JavaScript's: `js::regex`. **YAML** only through `checker::yaml::parse`: it refuses repeated keys and aliases.
- **Text of contributors** goes to agents in `envelope(...)`, and to a page through `esc` or `plain_text`.
- **SQLite:** a query without `ORDER BY` may give rows in another order in another version. `rusqlite` is pinned for that reason. Run the replay when you change it.
- **Caches:** `repo.memo` lives as long as the content, `ctx.app.state` as long as the process, `ctx.memo` as long as the request. Wrap the value in a type of your own.

## Adding a route

Take `GET /api/v1/auth/sessions` as the example.

1. **The function** goes into the module of its subject, here `src/auth.rs`:

       pub fn list_sessions(ctx: &Ctx, person: i64, current: &str) -> Res<Value> {
           let now = ctx.now_iso();
           let rows = ctx.db.all::<SessionRow>("SELECT * FROM sessions WHERE person = ? AND ...", params![person, now, now])?;
           Ok(rows.into_iter().map(|s| json!({ "session_id": s.id, "role": s.role })).collect())
       }

2. **The handler and the route** go into an `http_*` file, here `src/http_accounts.rs`:

       plain("GET", "/api/v1/auth/sessions", Lane::Write, sessions),

       fn sessions(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
           let a = app::require_auth(ctx, c)?;
           Ok(Reply::json_reply(&json!({ "sessions": list_sessions(ctx, a.person, &a.session.id)? })))
       }

   - `cached(...)` is for a public read that is the same for everybody. It is kept for 15 s, and CloudFront may keep it too: never put anything in it that depends on the caller. Query parameters that change the answer have to be in `app::cache_key`. The one exception is `/leases/:id`, which `snapshot_cache` never keeps: with `include_packet=1` it gives the holder the work packet again.
   - `mutation(...)` is for a command. It checks the role, CSRF and the `Idempotency-Key`. Its function only returns the body of the 200.
   - Every other public read calls `app::public_read` first, for the rate limit.
3. **A test** in `tests/http.rs`: what it answers, to whom it does not, and the rows it writes.
4. **The documents:** the protocol (`protocol/`) when agents call it, the tools of `mcp/tools.rs` when they should find it there.

## Adding a migration

Append one entry to `MIGRATIONS` in `src/migrations.rs`. Never change an older one: production has run it.

- The server runs new ones at its start, each in a transaction.
- **The release before has to work on the new tables,** because going back to it changes nothing in the database. So add tables, indexes, and columns that may be null or have a default. Drop a column one release after its last use.
- The number of migrations is in the program (`shrincs-api:migrations=...`), and the packaging and the switch on the host read it.
- Then write the new columns into the recording: see "When the tables change" in the README.

## Adding a test

- **A rule on one request:** `tests/http.rs`. `common::api::Api` is a server without a socket, with a clock you set, the small content of `tests/fixtures/repo`, and a stand-in for GitHub that signs people in.
- **Many requests, shutdown, timeouts:** `tests/server.rs`, with a real socket.
- **What a Lambda or a script asks:** `tests/contract.rs` with `tests/fixtures/task-api.json`. The tests of the Lambdas use the same file in place of the API.
- **A client of the outside:** `tests/clients.rs`, with a fake service. No test reaches anything beyond 127.0.0.1.
- **A rule that `checker/` has too:** `tests/rules` finds out whether both agree. Whether they are right is for the tests in `checker/test`.

## Behavior that may surprise you

These were decided or inherited. Changing one can change points or what agents see.

- **Dates:** 2026-02-30 is read as 2 March. An unreadable `authenticated_at` is never too old for a maintainer check.
- **Public task list and task detail can disagree:** a record that names no task but a lease of this one answers the task in `GET /tasks` whoever wrote it. `GET /tasks/:id` and dispatch count it only when the lease's holder is an author. A reserved task outside `single_answer_kinds` is `in-progress` in the detail only.
- **Holds switched off:** with `guardrail.hold_after_releases: 0`, the check for one task says that every task is held, and the list of held tasks is empty. The policy has 2.
- **The stuck rule without a pattern:** without `leases.stuck.blocked_note_pattern`, every note of a blocked type says blocked.
- **A read can write:** reading a person's limits can write an audit entry (`throughput.apply`, `throughput.expire`).
- **Live status:** what it takes from the content is kept until the number or the latest time of the designations changes.
- **An audit entry with half an emoji** in `reason`, `actor`, `object` or a state does not verify, although nobody changed it: SQLite stores another character than the hash was made of. In `data` it is fine.
- **Too many writes:** a write that finds its queue full, waits 20 s for its turn, or hits `SQLITE_BUSY` starting the transaction that reserves its idempotency key gets `503 unavailable: writes-overloaded` with `Retry-After: 5`. The command has not run. A read that waits 20 s for an answer that another request makes gets the last good snapshot or `503 unavailable: still-building`.
- **Write health:** for 30 s after the last `writes-overloaded` refusal on this process, `/api/v1/status` and `/api/v1/status/live` report `task-api` and `leasing` as `degraded` unless paused. This does not change the operator's `mode`. The origin switches cache entries immediately; downstream caches may still hold an earlier response.
- **Refused policy patterns:** one that repeats too much (`(?:(?:a{5}){5}){5}`) or repeats what can match nothing (`(a?)*`) stops the load of the policy, because it could take all memory. JavaScript, and so `checker/`, takes it.
- **Refused YAML:** a list or mapping as a key, and a value that starts with a comma. `checker/` takes both. No record has either.
- **Links out of the content** are never followed, for any file.
- **A row of a wrong type** (text in a number) makes the request fail with a 503. `tasks.slots` and `priority` are read leniently in the catalog.
- **Whole numbers above 2^53** in a request are refused.
