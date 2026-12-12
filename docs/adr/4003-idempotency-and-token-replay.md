# 4003 — Idempotency keys, stored responses and token-bearing replays

Status: ACCEPTED (owner, 2026-12-10)
Date: 2026-12-10
Spec references: REQ-601, 01 §6.2 ("Idempotent by" column), REQ-522, REQ-612

## Context
01 §6.2 says all mutating contributor/maintainer calls pass `Idempotency-Key`, but the table also lists natural
keys (lease ID + sequence, `poll_token`, `refresh_token`). Replaying a sign-in or refresh response would require
storing raw tokens, which the API must not do.

## Options considered
1. Key optional; natural keys only.
2. Key required on every authenticated mutation, plus the natural keys where listed; token-bearing responses
   replayed from memory only.
3. Store encrypted token responses.

## Decision
Option 2.
- Every authenticated mutating route requires `Idempotency-Key` (8–200 chars). Scope: (identity, key). Input hash =
  SHA-256 of method, path and raw body. Same key + same input within 24 h returns the stored status and body with
  `Idempotent-Replayed: true`; different input returns `idempotency-conflict`. Final 4xx outcomes are stored too
  (a retry gets the same answer); `rate-limited`, `unauthenticated` and 5xx are not stored.
- Heartbeat and extend additionally accept `seq`; a `seq` at or below the last applied one returns the current state
  without effect. Release with the same reason on an already released lease is a no-op.
- `device/poll` and `auth/refresh` take no idempotency key. Successful responses are kept in process memory
  only, keyed by token hash. The original 10-minute retry window has been superseded in the implementation:
  [ADR 5060](5060-refresh-replay-window-and-reuse-detection.md) describes the 60-second window and the
  single permitted refresh retry while the returned tokens are current. Other reuse of a rotated refresh
  token revokes the session.

## Consequences
A server restart loses the in-memory replay; a client that lost the response must sign in again.
