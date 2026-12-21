# 0003 — Static site rendered from repo content plus an API snapshot

Status: ACCEPTED (owner, 2026-12-10)
Date: 2026-12-10
Spec references: 01 §12, REQ-604, REQ-1211, REQ-1303, REQ-1314, REQ-702; 03 §2.3 A (static site on S3/CloudFront, dynamic routes to API host)

## Context
Most pages show repo records (findings, reviews, tasks, nodes). Some show live API state (board occupancy, leases,
audit log, ledger, status, intake items from open PRs). The spec puts static HTML on S3/CloudFront and routes
`/api/*` and unmerged intake pages to the API host, with exports refreshed every 15 minutes.

## Options considered
1. Astro SSR on the API host for every page.
2. Fully static site; live pages fetch JSON with client JS.
3. Fully static site built from repo content and a JSON snapshot of API state (`ApiSnapshot`, `checker/src/snapshot.ts`),
   rebuilt on every `main` push and on a 15-minute schedule; the API host additionally serves `/findings/<FND-id>` for
   intake items between rebuilds.

## Decision
Option 3. It keeps reading pages zero-JS (REQ-1314), keeps the web host powerless (REQ-1306), and makes the site
reproducible from git plus the audit export (REQ-614). The build reads `CONTENT_ROOT` (default: repo root) and
`API_SNAPSHOT` (path or URL; default: empty snapshot). Pages that depend on live state print the snapshot time next
to their data (REQ-1202).

## Consequences
Live pages can lag by up to one rebuild interval. The API host's intake renderer (REQ-1211) shows the
unreviewed text as written, in escaped paragraphs; the static page renders its Markdown after the merge.

## Amendment (2026-12-21): Live JS hydration for `/leaderboards/` and 4-hour static rebuild cadence
Static HTML remains built from git content plus the API snapshot so every reading page still works with zero
JavaScript (REQ-1314) and prints its embedded snapshot timestamp as a no-JS fallback. With progressive client-side
hydration (`/js/board-freshness.js` refreshing `/board/` from `GET /api/v1/board` and `/leaderboards/` from
`GET /api/v1/leaderboards` and `GET /api/v1/leaderboards/<board>/<window>`), live board and leaderboard views stay
fresh between rebuilds. The scheduled `site.yml` rebuild cadence moves to every 4 hours (`23 */4 * * *`), while
`site-freshness.yml` verifies both live API freshness (<=15 minutes) and static fallback HTML freshness and hydration
contracts (<=4.5 hours) every 30 minutes.
