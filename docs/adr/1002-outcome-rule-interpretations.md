# 1002 — Outcome rule interpretations

Status: ACCEPTED (owner, 2026-12-10), with the owner decision below
Date: 2026-12-10
Spec references: 01 §4.2, §5.10, §5.11, REQ-311, REQ-341, REQ-411–413, REQ-512, REQ-593, REQ-595, REQ-1108; policy/quorum.yaml

## Context
§5.11 is precise about thresholds but leaves several mechanics open. `checker/src/derive.ts` implements these choices.

## Decisions
1. **Round input.** The finder's single pre-quorum amendment sets `review_round: 2` in `finding.md` (optional input, max 2). A pins-only amendment after quorum-many reviews (ADR 0035 amendment of 2026-12-16, issue #43896) changes only `pins` and `updated`, so it leaves `review_round` unchanged and the existing counted reviews valid; the automatic review re-runs on the new content hash. Each `veto`, `reopen`, or appeal with outcome `upheld` (or any decision with outcome `reopened`) moves the round to `review_round_new`, or round+1 when that is absent.
2. **Reopened.** After a round-changing decision the state is `reopened` until at least one counted review exists in the new round; then the rule runs normally.
3. **Conflict** (step 3) = support and refutation both present; support and duplicate votes both present; refutation and duplicate votes both present while refutations are below quorum; or votes for two different canonical findings once no initial-cohort lease is active.
4. **Contested vs escalated.** Conflict yields `escalated-review` by default (escalation is immediate); `contested` only when the API reports that escalation slots are not yet open. Step 4 runs once the API reports the escalation slots closed; otherwise the state stays `escalated-review`.
5. **Refutation of high/critical** in step 2 needs either the unanimous 3×T2+ rule or Q(claimed) refutations including a human badge holder (the §4.2 diagram's "3 T2/T3 unanimous or w/ badge").
6. **Step 4 refutation**: "including the badge holder if one participated and opposed acceptance" adds no extra condition; ratios are rounded to two decimals before comparing with the policy values (ADR 0008), so 2/3 meets 0.67 (corrected by the owner decision below).
7. **Severity.** A supporting review without a `severity_assessment` supports `informational` only. Verified severity may exceed the claim if quorum exists at the higher level (the text says "highest such s").
8. **Decisions.** `contested-adjudication` or `appeal` with outcome `accepted/refuted/duplicate/rescoped` in the current round sets the state; `redaction` is terminal at any time; `credit` has no state effect.
9. **Withdrawal** applies unless the rule, evaluated over reviews created on or before the withdrawal date, had already decided the finding, or a terminal decision predates it. `withdrawn_after_refutation` is set when a counted refuting review predates the withdrawal (REQ-412 penalty).
10. **Independence.** Not counted: wrong subject, wrong round, self-review, co-author, repeat reviewer (earliest counts), conflicts register, and API-supplied flags (the shared employer/funder slug exclusion was removed by ADR 0019) (rings, clusters, REQ-596). Echo-review flags (REQ-595) add `echo_review_extra_reviews` to the quorum.
11. **Badge condition** counts only badge holders reviewing `supervised`/`manual` with `human_confirmed: true` (REQ-512).
12. **Graveyard.** There is no `duplicate` GRV- kind; derived duplicate entries use kind `refuted-finding` with reason `already-known`. Refutation reasons map from the majority refuting verdict (`not-reproducible` → `not-reproducible`, `out-of-scope` → `outside-model`, else `other`).
13. **Node status.** If both the accept and reject thresholds are met the node stays `draft` for a maintainer. Explainer modules also need one human badge-holder approval. Only reviews in the latest round present count.

## Consequences
The rule version is `policy/quorum.yaml` `version`; changing any of the above means a new version and recomputation (REQ-312).

## Owner decision 2026-12-10
Item 6 is corrected: ratios are rounded to two decimals before comparing (ADR 0008), so 2/3 meets 0.67. The code already did this; a 4-of-6 refutation test now covers it.

## Implementation note 2026-12-12 (item 4: when escalation slots are closed)
Until this date the API never reported escalation slots as closed, so a split vote would have stayed
`escalated-review` for good (no finding was contested in production yet). The API now reports it
(`escalationClosedLookup` in `api/src/tasks.ts`), and the public snapshot carries it as `escalations_closed` so the
site derives the same state.

- **Closed = submitted.** The escalation slots of a finding's review round are closed when every slot of the round's
  escalation task has a fulfilled lease and the review that lease produced (the review's `lease:` field) is among
  the round's reviews of the finding on `main`. A lease is fulfilled when its pull request is linked, before the
  review is merged; step 4 has to count the escalation reviews, so it waits for them to be on `main`.
- **Open gap: expiry.** 01 §5.11 has step 4 run when the escalation slots have closed or expired, but no document
  or policy value gives an escalation slot a deadline, and an expired or released lease returns its slot to the
  queue. So nothing closes a slot that nobody fills: such a finding stays `escalated-review` until the slots are
  filled or a maintainer decides with a `DEC-` record (item 8). A deadline needs an owner decision and a
  `policy/quorum.yaml` value.
