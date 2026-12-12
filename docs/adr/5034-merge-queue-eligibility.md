# 5034 — merge-queue eligibility and API calls

Status: PROPOSED
Date: 2026-12-10
Spec references: 01 REQ-751, REQ-752, REQ-753, REQ-755, REQ-762, REQ-564; 03 §2.3 D step 6, §3.2 (merge-queue row), T-31

## Context
The spec says merge-queue adds PRs "whose required checks pass" to GitHub's merge queue and never merges
platform PRs (REQ-753), while REQ-755 says CODEOWNERS-approved `baseline/` PRs are enqueued. GitHub REST has no
merge-queue endpoint.

## Decision
- A PR is enqueued only when all of these hold: it is open, not a draft, and based on `main`. It carries none of
  `hygiene:lease-unverified` (held until the reconciler links it, REQ-564), `hygiene:conflict`,
  `hygiene:superseded` or `kind:platform`. The newest `shrincs-gate` check run on the head SHA from App
  `shrincs-review-bot` is `completed/success`. It is not already in the queue. GitHub reports `mergeable: true`
  (not `dirty`), and the head SHA is unchanged since the check was read. It touches no platform path from
  `policy/paths.yaml` other than `baseline/**`.
- Enqueue uses GraphQL `enqueuePullRequest(pullRequestId, expectedHeadOid = checked SHA)`. Squash-only and
  batching (≤ 50 / 15 min) are repo merge-queue settings, not code. No approve, merge, push or ruleset call
  exists in the port.
- A typed `UNPROCESSABLE` refusal from the enqueue mutation skips only that PR. It counts toward the attempt cap.
  Other errors still surface. A refused PR never entered the queue: a relevant webhook or scheduled scan can try
  again when its missing check arrives.
- The existing queue-entry lookup also reads the PR's last two removal times. After one removal since the latest
  green gate, wait 15 minutes before retrying. After two, stop until a fresh gate passes (`queue-retry-limit`).
  This counts removals regardless of cause, including manual removals. A new head or a fresh PR evaluation can
  clear the hold. Check the group's per-PR reason codes first. PR gate runs carry `external_id: pr:<number>` so
  a different PR with the same commit cannot clear the hold. Older untagged gates remain eligible.
- Review and check webhooks target the named PRs. If a fork check omits PR numbers, look up the commit's open
  PRs and verify their current head. Unresolved associations wait for the schedule. Destroyed groups do not
  trigger scans or a new gate.
- Scheduled scans walk creation-ordered pages, rotating the starting page every 15 minutes and the starting
  row on each cycle. This spreads the default 120-call budget across the backlog even when one PR consumes
  many file pages. It is not a durable cursor: page boundaries can move; without a `last` link we start on
  page one. Each run attempts at most 50 enqueues by default.

## Consequences
- `broker-merge` must allow GraphQL with its token (contents:write + pull_requests:write are enough for
  `enqueuePullRequest`; UNVERIFIED against GitHub docs).
