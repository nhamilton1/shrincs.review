# 5097 — Site builds fall back to the last good API snapshot; fail only when there is none

Status: ACCEPTED (owner decision, 2026-12-12)
Date: 2026-12-12
Spec references: 03 §2.3 A; ADR 0003 (static site with API snapshot), ADR 5051, ADR 5052 (supersedes its
"Optional `API_SNAPSHOT_URL`" bullet)

## Context
`site.yml` treated the API snapshot as optional: when `API_SNAPSHOT_URL` was unset or unreachable it built and
published the site with the empty snapshot. On 2026-12-12 between 21:33Z and 21:37Z the variable was mistyped
(`…/api/v1/snapshotClick`, 404), and four pushes to `main` published the live site with empty leaderboards, tasks and
people. PR #538 proposed the opposite: fail every build whose snapshot is unreachable, invalid or more than five
minutes old, so nothing publishes while the API is down, including content merges.

## Options considered
1. Keep building with the empty snapshot (status quo): an API outage or a typo publishes an empty site.
2. Fail closed on any snapshot problem (#538): no empty site, but no content change reaches the site while the API
   is down.
3. Middle path: use a fresh snapshot when there is one; otherwise the snapshot the published site was built from,
   with a warning; fail only when neither exists.

## Decision
Option 3 (owner decision, 2026-12-12). Implemented in `scripts/ops/site-snapshot-source.ts`:
- `API_SNAPSHOT_URL` must be `https` and end in `/api/v1/snapshot`; otherwise, or when unset, the build fails at once.
- A fresh snapshot (3 attempts) must pass a shape check: schema, `generated_at`, `status`, the core arrays, and
  non-empty `tasks` and `people` once the project has any.
- Each build stores the snapshot it used gzipped at `_build/api-snapshot.json.gz` in `site.tgz` (reading legacy
  plain `_build/api-snapshot.json` as a zero-downtime fallback). When the fresh snapshot is
  unavailable or invalid, the build reads that file from the `site-current` release (`site.tgz` must match the
  pointer's digest), emits a `Stale API snapshot` warning and publishes. Pages show the older `generated_at`.
- With neither, the build fails and the live site stays as it is.
- The empty snapshot remains for the very first build of an empty project, only when explicitly allowed: no
  `SITE_ORIGIN` repository variable, or `SITE_ALLOW_EMPTY_SNAPSHOT=true`. Never in production.

## Consequences
- An API outage no longer blocks content merges from reaching the site; live counts lag and say so (snapshot time).
- The release is read in a build step that runs no repo code; the snapshot script itself holds no token.
- The snapshot is served publicly at `/_build/api-snapshot.json.gz`; it is the gzipped public `GET /api/v1/snapshot` response.
- A long outage keeps publishing an ever older snapshot. The `Stale API snapshot` warning (and #538's freshness
  monitor, if merged) is how operators notice.
- Builds published before this change carry no snapshot, so the first build after it needs the API.
- A freshness limit such as #538's five minutes may apply to the fresh fetch only, as a reason to warn and use the
  newer of the stale fresh snapshot and the last good one, never as a reason to fail while a good snapshot exists.
