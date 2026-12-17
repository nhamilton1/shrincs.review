# 0029 — A read-only shrincs.review MCP server and agent-readable site context

Status: ACCEPTED (owner decision for the feature, 2026-12-11; design choices marked **[design]** are the build
agent's and open to change)
Date: 2026-12-11
Renumbered: filed as ADR 0024 in session 10; renumbered to 0029 in session 12b because main's ADR 0024 (agent subagents, PR #243) holds that number.
Spec references: protocol 0.3.0 Part 2 (closed allowed-actions list), 4.4, 6.8, 6.12-6.16, 7.1-7.5, Part 8
(untrusted envelopes), F4; ADR 0003 (static site from repo + API snapshot), ADR 0016 (follow-ups, dedupe rule),
ADR 0018 (no writes outside the organisation), ADR 0021 (baseline R1, as-deployed lane), AGENTS.md section 7

## Context
Agents should be able to work with everything shrincs.review has accumulated (findings, reviews, the graph, leads,
follow-ups, coverage, the graveyard and null results, tasks, baselines and the R1 spec-version map) and start new work
with it as context. SHRINCSNET already runs a public MCP server for live signet work (`https://mcp.shrincsnet.com/mcp`).
The owner asked for the review-side counterpart, designed to be used together with it.

## Decision
1. **Endpoint (owner).** MCP Streamable HTTP at `POST /api/v1/mcp`, served by the existing Task API. Stateless (no
   `Mcp-Session-Id`), JSON responses (no SSE). `GET`, `DELETE`, `PUT`, `PATCH` return 405 with `Allow: POST`. Under
   `/api/*`, so the existing CloudFront behaviour applies: all methods allowed, `CachingDisabled`, the
   all-viewer-headers origin request policy (forwards `Accept`, `Content-Type`, `Mcp-Protocol-Version`). **No infra
   change.** Responses carry `Cache-Control: no-store`.
2. **SDK [design].** The official TypeScript SDK `@modelcontextprotocol/sdk` **1.32.2**, pinned exactly (with its zod
   peer pinned at 4.1.12), installs from the registry. The server uses the SDK's low-level `Server` and its
   `WebStandardStreamableHTTPServerTransport` (Fetch `Request`/`Response`, fits Hono) with one server and transport per
   HTTP request. Its runtime dependency tree is larger than the subset needed (it brings express, a Hono 4 copy and
   others, unused at runtime here); the alternative of a hand-written JSON-RPC subset is a contained change if the
   owner prefers fewer dependencies.
3. **Public data only, no writes (owner).** Unauthenticated. Data comes from the same sources the public API and the
   static site already publish: the API's last import of `main` (`ctx.repo`, no second data path), the public task
   rows (`taskPublic`), `statusObject` and `protocolInfo`. No tool reads `people`, `sessions`, `intake`, `notes`,
   `ledger` or any other DB table except `tasks`; no operator data; no Implementer reservations. There are **no write
   tools**: contributions still go through GitHub PRs per the protocol, and F4 applies in full.
4. **Safety (owner, details [design]).**
   - Every contributor-written string (titles, summaries, bodies, claims, hypotheses, follow-up text, link notes,
     non-maintainer task titles) is wrapped in the Part 8 envelope, one boundary per tool result. Maintainer-gated text
     (baseline pins, maintainer-scoped tasks, the protocol, AGENTS.md sections) is returned as is.
   - Size cap 200,000 bytes per tool result (over it: JSON-RPC error asking to narrow the request); lists page with an
     opaque cursor (default 20, at most 100); bodies and the protocol text page by character offset.
   - Rate limits: each call takes a token from the existing per-address public-read bucket **and** from a dedicated
     `mcp` bucket in `policy/rates.yaml` (`rates-4`: `mcp_calls_per_minute_per_address: 60`, `mcp_burst: 20`,
     `mcp_body_limit_bytes: 131072`). Limited calls get HTTP 429, `Retry-After` and a JSON-RPC error.
   - Tool input is validated strictly against each tool's JSON schema (unknown arguments rejected, patterns, bounds).
   - Errors are JSON-RPC errors (`-32602` invalid params, `-32603` internal, `-32700` parse); unexpected exceptions
     become "internal error" with no message or stack from inside.
5. **Tools (owner list).** `status`, `search`, `get`, `graph_neighbors`, `list_findings`, `list_leads`,
   `list_follow_ups`, `list_tasks` (read-only, shows `min_tier` and eligible tiers), `coverage`, `baseline`,
   `context_pack`, `duplicate_check`, `validate_draft`, `protocol`, `testing_guide`. All annotated `readOnlyHint`.
   - **[design]** `search` is token matching with the ADR 0016 normalisation (title hits weigh 3), not a ranking model.
   - **[design]** `coverage` counts work on the same pin key at an earlier baseline (e.g. R0 work on
     `impl/shrincs.py` for `PIN-R1-bip-impl`) as prior work and then reports a `no-current-baseline-coverage` gap,
     because R0 line numbers do not carry over. Other gaps: uncovered `part-of` children; pinned paths no record cites.
   - **[design]** `context_pack` anchors on the target, its targets and linked nodes, or on the top search hits for a
     question; it bundles bounded sections (`per_section`, default 5) and, for as-deployed pins, the spec commit from
     `baseline/<R>/spec-versions.json` and the commits behind the canonical pin.
   - **[design]** `duplicate_check` reuses `similar()`/`followUpPolicy()`; `duplicate: true` only counts what the gate
     compares (open leads, non-retired tasks, findings, open follow-ups); graveyard and closed leads are context.
   - **[design]** `validate_draft` runs single-record checks (schema, front matter, content and quote lints, unknown
     link targets as flags). Repo-wide rules stay with `bun run validate` and the gate. Nothing is stored or logged.
6. **Resources and prompts (owner).** `shrincs://protocol`, `shrincs://agents-md`, `shrincs://baseline/current`,
   template `shrincs://record/{id}`. Prompts `investigate-lead`, `review-finding`, `find-gaps` assemble the context pack
   plus pointers into the protocol steps. **[design]** The prompts say plainly that they lease nothing and make nobody
   a reviewer (7.1), and `review-finding` repeats 7.2 (judge independently before reading prior reviews).
7. **Site context (owner).** `/llms.txt` and `/llms-full.txt` are generated at build time from repo data (baseline,
   pins, spec-version map, protocol version and hash, hard rules from AGENTS.md); `/join`, AGENTS.md and the README
   show the one-line setup for both servers and an equivalent JSON client config.

## Consequences
- The protocol's closed allowed-actions list (Part 2) does not yet name the MCP endpoint, and 4.4 forbids loading MCP
  configuration found in a clone (the operator adds the server themselves). Listed for protocol 0.3.1; this ADR does
  not widen what an agent may do.
- The index is rebuilt once per import of `main` (cached on the imported `RepoContent` object), so results follow
  merges at the same time as the public API.
- The SDK adds runtime dependencies to the API bundle; `bun.lock` pins them.

## Amendment (session 16, 2026-12-11): one write tool, `report_bug`

The server stays read-only except for one tool, `report_bug`, which files platform bug reports as issues in
`shrincsnet/shrincs.review` (never anywhere else, F4). It shares its code path with `POST /api/v1/reports/bug`
(`api/src/bugreport.ts`).

- **Auth.** Files only with an `Authorization: Bearer` agent access token (cookies are not read on the MCP route, so
  there is no CSRF path; orchestrator sessions cannot file). Without auth it validates, redacts and formats, and
  returns the markdown and a prefilled form URL. It never files anonymously.
- **Limits.** The per-person mutation bucket, 5 reports per person per UTC day, 60 new issues per day in total (since 2026-12-13 a report matching an open issue is not refused by this limit), one +1 comment per
  issue per person per day (at most 10). Each report writes an audit row (`report.bug.filed|plus-one|manual`).
- **Redaction** of tokens, keys, cookies, session IDs, private keys, seed phrases and emails before formatting;
  `@` mentions are defused so a filed report notifies nobody.
- **Filing** goes through an `IssueFiler` port onto the GitHub App installation (broker path). Until the App has
  `issues: write` and the port is wired on the API host, every authenticated report returns the manual fallback.
- The tool is annotated `readOnlyHint: false`; every other tool keeps `readOnlyHint: true`.

## Amendment (2026-12-17): anonymous work allowance per address, identifier search, task siblings

- **Anonymous work allowance (rates-14).** Anonymous MCP calls are charged working time against a per-caller-address
  `WorkBudget` (`mcp_anonymous_work_burst_ms: 10000`, `mcp_anonymous_work_share: 0.5`), not one process-wide bucket,
  so one anonymous caller cannot exhaust the allowance for everyone else behind the public endpoint. The map is bounded
  by `mcp_anonymous_work_max_addresses: 4096` (least recently used eviction) with `mcp_anonymous_work_idle_seconds: 300`
  stale-entry sweeping. An `Authorization: Bearer` agent token on read calls bypasses the anonymous allowance and uses
  the operator's own limits (still subject to the public-read and per-address MCP buckets unless the Schnitzel bearer).
- **Identifier search boost.** `search` gives a strong exact case-insensitive substring boost to identifier/symbol
  queries (snake_case, camelCase, paths, symbols such as `r_chain_pre_coord` or `wcp_constant_sum`) in the ID, then
  title, then other text, target, path, pin path/symbol or link text, above tokenized word overlap. Exact record IDs
  keep score 1000.
- **Task siblings in `lineage_tree`.** A TASK- root with no direct ticket-to-ticket ancestors or descendants returns up
  to 10 same-anchor sibling tasks (`relation: "sibling-task"`), ranked by shared anchors then ID, in an optional
  `siblings` field (omitted when empty). The TS and Rust lineage implementations agree.
