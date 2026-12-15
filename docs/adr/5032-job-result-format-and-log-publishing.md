# 5032 — Job result object format, collection guard and log publishing

Status: PROPOSED
Date: 2026-12-10
Spec references: 03 §2.3 B (Outputs & single-use S3 upload, Logs, Trust in results), §2.3 D step 5, T-12, T-13; 01 REQ-572, REQ-577

## Context
03 fixes the key `results/<instance-id>/result.tar.zst` (≤ 100 MiB, `If-None-Match: *`) but not what is inside.
zstd needs a decoder. `node:zlib` has `zstdDecompressSync` since Node 22.15 (marked experimental); the local
toolchain is Node 22.24 and `@types/node` 22.20 types it.

## Options considered
1. zstd tar via `node:zlib` (no dependency) plus a small in-house ustar reader.
2. Switch to `result.tar.gz` (zlib gunzip, stable API) — would change the key in IAM, the S3 notification filter
   and the host agent.
3. A JSON manifest plus a separate log object — two single-use keys per instance, more IAM.

## Decision
Option 1, keeping the key from 03. The archive holds exactly `manifest.json` (≤ 64 KiB) and optionally `log.txt`;
any other member, any link or device entry, a duplicate member or a bad header checksum makes the result
invalid. Decompression is capped (`maxOutputLength`, default 128 MiB) so a zstd bomb fails closed. Manifest
schema `shrincs-result-1`: `{schema, instance_id, job_type, status: passed|failed|error, exit_code (-1..255),
duration_s (0..86400), tests?: {passed, failed, skipped}}`. Unknown keys are rejected, and `instance_id` and
`job_type` must equal the job row. A valid manifest → `DONE` (`passed` → success, `failed` → failure) or `FAILED`
(`error`); an invalid one → `FAILED` with reason `result-<code>` and no published log.

Single-collection guard: a conditional write that sets `collected_at` only if it is absent and the row is
`RUNNING` (or `CANCELLED` for cancellations). The S3 result, the reaper's timeout and the dispatcher's
staging failure all use it, so exactly one of them completes the check. A transient S3 read error releases the
claim and rethrows, so the Lambda retry can collect. So does a failure to publish the log or to write the
conclusion. The release is conditioned on no `conclusion` yet, so a write whose reply was lost after it landed
keeps the claim. Once the conclusion is recorded, a failed check-run update keeps the claim. A redelivery that
loses the claim (`duplicate`) then completes the check run from the recorded row fields (outcome
`duplicate:check-completed`, counted as `duplicate`). The collector sets `check_completed_at` once the check
run is completed; until then every duplicate retries it. If the row has no check run ID yet, a duplicate waits
until the claim is older than the collector timeout (120 s), so it cannot race a winner that is still running.
Known gap: if the winner creates the completed check run and then fails to store its ID, the next duplicate
creates a second completed run with the same conclusion. When a release itself fails, its error replaces the
original one (the original stage is still logged), as for read errors.

Logs: decoded as UTF-8 (invalid bytes → U+FFFD), capped at 20 MiB, CR/CRLF → LF. ESC/C1 string sequences (OSC
incl. OSC-52, DCS, SOS, PM, APC), CSI sequences, the remaining C0/C1 controls except TAB/LF, DEL and the BiDi
controls (U+061C, U+200E/F, U+202A–E, U+2066–9) are removed. A collector-written REQ-572 banner and an untrusted
envelope with a random boundary go around the log. It is written to the artifacts bucket at
`logs/<job_id>/<instance-id>.txt` with `Content-Type: text/plain; charset=utf-8` and `Content-Disposition: inline`.
`X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox` must come from the CloudFront response
headers policy on `artifacts.shrincs.review`. The check run gets `details_url` = log URL and a fenced summary of
collector fields only (job type, job ID, commit, attempt, market, conclusion, status, exit code, duration, test
counts, reason code, log URL).

## Consequences
- The Lambda runtime must provide Node ≥ 22.15 (UNVERIFIED for `nodejs22.x` at deploy time). If it does not,
  every result fails as `result-decompress`; the fallback is option 2.
- The host agent in the runner image must write exactly this format (`infra/images/runner`, other package).
