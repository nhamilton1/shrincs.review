# 0044 — Use Effect for the Task API runtime

Status: Proposed
Date: 2026-12-13

## Context

The Task API must finish accepted mutations before closing SQLite. It also owns
scheduled jobs, content imports and outgoing HTTP requests with deadlines.
Hono handled routing, leaving each of those lifetimes to application code.

## Decision

PR #8121 replaced Hono with `effect@4.2.1` under ADR 0004. Keep `effect` and
`@effect/vitest` pinned to exactly `4.2.1`. Use scoped workers and HTTP clients,
`HttpRouter` for routing and `HttpApi` for typed read and mutation contracts.
Build the router before binding the
listener so an invalid route graph fails startup, including the health gate.
MCP still uses the Fetch boundary described in ADR 0029. Each POST owns a
scoped server and transport. Close both even if connection setup fails.

Read each signed or replayable body once, enforcing the byte limit before
parsing JSON. A client disconnect signals the GitHub transport, but the
handler joins any started write. Forced shutdown races the transport only:
a late OAuth result cannot resume a database write after the handler exits.

Keep ADR 0002's single `node:sqlite` connection, WAL and synchronous
`BEGIN IMMEDIATE` transactions. The Effect SQL adapter borrows that connection
for reads only. It must neither close it nor introduce an asynchronous yield
between a mutation and its audit entry. The HTTP snapshot shares the router's
SQL client. File export reads the full history in one transaction and releases
it before hashing or writing the segments.

## Consequences

The HTTP, HttpApi and SQL modules include APIs marked `@stability unstable`.
Even a patch upgrade requires checking the router options, request cancellation,
response encoding and `SqlConnection` implementation against the pinned source.
Run the HTTP compatibility, abort, SQLite, worker and host packaging tests on
each upgrade. Compare the extracted release under Bun, not only the Node tests.

Both `app/server.js` and `app/hostctl.js` bundle Effect through shared imports.
Roll back the complete host release, including the pre-start `hostctl fetch-secrets`
command. No database migration is required. With the same settings and policy,
rolling back to the Effect runtime from #8121 preserves the automatic review
gate during startup import.

Check the ledger and pending review jobs when changing the gate or rolling
back to a release that predates it. Enabling the gate can reverse previously
settled entries under request ID `startup`. Disabling it can post them again.
Rolling back code does not remove ledger history.

A mutation reserves its replay key before external work. If the process exits
before recording the result, both releases can return the stored 503 response
until the replay window expires. Check the original operation before retrying
with a different key: the external service may already have acted.
