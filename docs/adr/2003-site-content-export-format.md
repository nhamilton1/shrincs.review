# 2003 — Shape of the site's content-addressed data export

Status: ACCEPTED (owner, 2026-12-10)
Date: 2026-12-10
Spec references: 01 REQ-1303, §11.6 "Full export"; 03 §2.3 A "Data export"

## Context
The spec requires a manifest of content-addressed files holding everything the site shows, but fixes neither granularity nor schema.

## Options considered
1. One file per record (100k+ files at REQ-1311 scale).
2. One file for everything (every rebuild changes the single hash).
3. One file per record family (findings with outcomes, index rows, nodes, tasks, pins, graveyard, people, governance, activity, policy versions, protocol versions).

## Decision
Option 3. Files are written at build time as compact JSON to `/data/content/<sha256>.json` (hash of the exact bytes)
and listed in `/data/content-manifest.json` (`schema: shrincs-content-manifest/1`,
`files[]: {name, description, sha256, path, bytes, records}`).
Volatile snapshot metadata (`generated_from_snapshot`, `ledger_entry_count`, `ledger_max_seq`) lives in
`content-manifest.json` only, never inside shard payloads, so unchanged families retain identical SHA-256 filenames
across snapshot ticks.
The `nodes` and `findings` families export structured front matter and metadata (with `body_bytes` on `nodes`) and
omit duplicate full Markdown bodies, which are served on the static record pages and in git.
Large record families (`nodes`, `findings`, `tasks`, `graveyard`, `activity`) are byte- and count-bounded
(at most 10,000 records and 48 MiB per shard, emitting any oversized single row alone): shard 0 keeps `<family>` and
subsequent shards are named `<family>-part-2`, `<family>-part-3`, and so on under the same manifest schema.
The API's own `data/api-manifest.json` (audit and ledger segments) is separate, as in 03 §2.3 A.

## Consequences
Consumers re-fetch only families or shards whose hash changed, and every export file stays well below the
`site-deployer` single-file cap while keeping `site.tgz` compact.
