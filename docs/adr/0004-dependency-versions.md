# 0004 — Dependency major versions

Status: ACCEPTED (owner, 2026-12-10); amended 2026-12-13
Date: 2026-12-10
Spec references: C37; 03 §2.3 A ("Bun + TypeScript 6, Astro 5 + Tailwind CSS v4, Hono + SQLite, oxlint + vitest + playwright")

## Context
The registry offers newer majors than the spec names for some packages (TypeScript 7, Astro 6). The spec names
no major for Hono, vitest or oxlint.

## Decision
Follow the spec where it names a major: TypeScript 6.0.3, Astro 5.18.2, Tailwind CSS 4.3.5 (`@tailwindcss/vite`).
Elsewhere take the current release, pinned exactly: Hono 5.0.1, vitest 5.1.2, oxlint 1.97.0, `@playwright/test`
1.65.2 (matches the preinstalled browsers). All versions are exact in `package.json` and locked in `bun.lock`.

## Consequences
Upgrading TypeScript or Astro past the spec's majors is a platform PR plus an ADR.

## Amendment (2026-12-13): replace Hono with pinned Effect v4
The Task API (`@shrincs/api`) replaces `hono@5.0.1` with exact-pinned `effect@4.2.1` (and dev dependency
`@effect/vitest@4.2.1`) for HTTP routing, `HttpApi` contracts, SQLite read queries, configuration, and background
workers. Both versions are exact in `api/package.json` and locked in `bun.lock`.

The Effect modules adopted on the request and read paths (`effect/http`, `effect/http-api`, `effect/sql`,
`effect/reactivity`, `effect/schema`'s JIT compiler, and `FindMyWay` router configuration) carry
`@stability unstable` in `effect@4.2.1`. Because unstable modules have no semver stability guarantee across minor
or patch releases, `effect` and `@effect/vitest` must remain pinned to exact versions and every upgrade must
re-audit these HTTP, `HttpApi`, `Reactivity`, and `SqlConnection.Connection` (`api/src/sqlite-reads.ts`) contracts.
