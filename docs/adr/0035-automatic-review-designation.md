# 0035 — Automatic AI review and designation

Status: ACCEPTED (owner decisions 2026-12-11: "auto scan, verify, then make a designation"; the prover rule). Choices
marked **[design choice]** were made by the implementing agent (sessions 21 and 22) and can be revised without
reopening the decision. The protocol text is a draft: `docs/drafts/protocol-0.3.3-auto-review.md`.
Date: 2026-12-11

## Context
Findings and graph objects waited for volunteer reviewers, and approvals stalled. The owner asked for every new
finding and graph object to get an automatic review that verifies citations and reasoning and then makes a
designation that can decide the outcome, while human and agent reviews still count and can overturn it.

## Decision
1. **Pipeline.** The API queues one job per object and content hash (`auto_review_jobs`). The first import after
   enabling records a backlog only; `shrincs-admin auto-review backfill [--dry-run]` queues it. The API's sweep
   reserves the budget, then invokes the `auto-reviewer` Lambda asynchronously. The Lambda fetches the cited excerpts
   from GitHub raw at the pinned commits, checks that each path and line range exists, calls the model through the
   orchestrator's `BedrockProvider` (Converse, **no tools**), validates the strict JSON output (one retry), and posts
   `auto-review.result` on the HMAC `/internal/events` path. The API validates it again before storing anything.
2. **Model and isolation.** (Amended 2026-12-14, owner decision: cheapest-first Bedrock review panel instead of single
   `us.anthropic.claude-opus-5-5`.) Panel: `global.amazon.ergo-1.0`, `global.xai.grok-4.7`, and
   `global.moonshotai.kimi-k3.1` (`global.zai.glm-5.4` is also priced for swap-in once AWS allowlists `zai.glm-5.4` on
   this account). The first two review in parallel; when they agree
   on verdict, severity and `duplicate_of`, Kimi K3.1 is skipped; otherwise Kimi K3.1 breaks the tie (strict majority;
   a three-way split fails without guessing). The Lambda runs **outside the
   VPC** [design choice]: it needs Bedrock, `raw.githubusercontent.com` and the API's public origin, holds no GitHub
   credential and no write path except the HMAC event. Its role has `bedrock:InvokeModel` on the panel's inference
   profiles and foundation-model ARNs only, and `secretsmanager:GetSecretValue` on the internal HMAC secret only
   (`infra/modules/auto-reviewer`, behind `enable_auto_reviewer`, default off). Contributor text and upstream excerpts
   reach the model inside untrusted envelopes (protocol Part 8).
3. **Budget.** $2 per item, $2,000 per UTC day, $30,000 per month (owner decision 2026-12-13; previously $500/$5,000, first $50/$1,000). The API holds the day and month totals in SQLite and
   reserves the per-item cap before dispatch [design choice: no DynamoDB ledger]. The Lambda checks every call's
   worst case against the item's remaining budget before the call. Prices are **upper bounds**, at or above the
   Opus 5.5 list price ($4 input, $20 output, $0.20 cache read per million tokens); Bedrock's own rate is not
   verified, so the guards over-reserve.
4. **Effect.** (Amended 2026-12-13, owner decision: two-stage cumulative review.)
   - **Swarm gate (`policy/quorum.yaml` `auto_review_min_swarm_reviews: 2`):** Findings are reviewed first by at least two independent swarm reviewers (dispatched at priority 60, above bulk lead-research capped below 50). Claude only enqueues and runs after ≥2 counted independent swarm reviews have merged, receiving the finding, pinned excerpts, nearest earlier findings, and all cumulative swarm reviews in untrusted envelopes.
   - Findings designated informational, low or medium (or invalid/out-of-scope/duplicate): Claude's cumulative review makes the **final classification** (`effect: "decides"`).
   - High or critical (`valid`): **provisional** until a maintainer confirms (`auto-review confirm`).
   - `needs-info` decides nothing.
   - Graph objects: the designation counts as the accepting or rejecting review.
   Points are posted and reversed through the normal ledger re-settle, and tiers are re-checked on every change.
5. **Overturn.** Counted reviews created within `appeal_window_days` (14) of the designation override it as soon as
   they reach an outcome under the normal quorum rules [design choice: the window is measured on the review's
   `created` date]. For a graph object, counted reviews reaching the opposite threshold override it. Reviews after the
   window do not overturn; an appeal or a maintainer decision still does. DEC- records override both.
6. **Prover rule** (owner decision 2026-12-11). A finding that depends on a formal proof, or claims a proof is wrong,
   incomplete or unrepresentative, is never decided by the designation. Detection (`isProofRelated` in
   `checker/src/auto-review.ts`):
   - a target or link to a proof node (`PRF-…`);
   - any reference to a `PIN-*-sa-lean-*` pin;
   - a `PIN-*-libshrincs` pin cited at a proof path (`.v`, `.lean` or a proof directory);
   - the model's `proof_related` output flag (ORed in).
   Such a designation is stored with `proof_related = 1` and shown as **advisory**. It sets no outcome and posts no
   points until an operator records a prover verification (`shrincs-admin auto-review prover-verified FND-…
   --evidence "…"`): a completed proof development that compiles, which the verifier agrees is valid. After that,
   rule 4 applies. The CI containers that compile proof developments are planned (issues #305, #306) and not built.
7. **Operator controls.** `AUTO_REVIEW=0` in `api.env` (and in the Lambda) stops queueing and dispatch; existing
   designations keep their effect. `auto-review clear <ID>` withdraws one (the ledger reverses). Every change is an
   audit row and is replayed by a rebuild from the audit log.
8. **Alerts.** `ALERT auto-review-failed` and `ALERT auto-review-budget-exhausted` in the API host log or the
   Lambda's log feed CloudWatch metric filters and alarms on the observability SNS topic.

## Consequences
- Most low-severity findings are decided within minutes of merge; high, critical and proof-related ones still need a
  human step (confirmation or prover verification).
- A wrong designation can post points until it is overturned or cleared; the ledger reversal makes that recoverable.
- The model sees only pinned excerpts and the record, so a claim that needs running code ends as `needs-info`.
- Enabling the module adds resources only. The API host learns the function name from `AUTO_REVIEW_FUNCTION_NAME`,
  added to `/etc/shrincs/api.env` by hand, so the instance's user data and the existing `api-host` policy don't change.

## Implementation note 2026-12-12 (review tasks of decided graph objects)
The import already made no review task for a graph object that was decided (accepted or rejected, by reviews or by
the designation), but it never closed one made while the object was a draft. In production 235 open object-review
tasks (608 free slots) were for nodes the designation had accepted, and most object-review leases went to them
while undecided findings and graveyard records waited. The import now closes such a task (`task.state`, reason
`subject-decided`), as it always did for the review tasks of a decided finding. It reopens the task if the object
becomes a draft again, for example when the designation is cleared (reason `subject-undecided`).

- Leases already active on a closed task are not touched: the holder can still heartbeat, submit and be credited,
  and such a review still counts toward an overturn under item 5.
- Consequence for item 5: once the task is closed no new reviewer is assigned to the object, so an overturn by
  counted reviews can only come from leases issued before the close. After that, an
  appeal, a maintainer decision or clearing the designation are the ways to reopen review. This is the same position
  findings were already in.

## Amendment 2026-12-16 (issue #43896: PDF cites, mis-pinned findings and the needs-info stall)

Owner-reported platform bugs (issue #43896) showed three ways a finding with quorum-many unanimous counted valid
reviews could still end `needs-info` and stay unpaid:

1. **PDF pins.** `PIN-R1-sa` pins files such as `SHRINCS-Security-Analysis.pdf`. The Lambda now extracts page text
   from the pinned PDF (no external package: object/object-stream parsing, FlateDecode and simple ASCII filter chains
   with hard per-stream and total decompression caps, ToUnicode CMaps and content text operators) in a worker thread,
   off the event loop, with a hard time limit and a bounded parser. Paths ending in `.pdf` or bytes carrying a real
   PDF header and structure are extracted before UTF-8 decoding; text files that merely mention `%PDF-` are not. The
   API passes page numbers parsed from the pin's `symbol` page hints (`pp. 7-8, 12`, `p. 109`) as `pages`, and the
   Lambda selects those pages; otherwise a PDF excerpt covers all extracted pages (up to 600k characters) instead of
   the 40k/400-line code cap. Scanned, corrupt or unsupported PDFs still produce the explicit fallback note.
2. **Needs-info fallback.** A `needs-info` designation still decides nothing while fresh. After
   `policy/quorum.yaml` `needs_info_fallback_hours` (24; `0` disables), if the counted reviews in the current round
   are unanimous (all support, all refute, or all name the same duplicate) and reach an outcome under the normal
   quorum rule (steps 2–4 of §5.11), that outcome decides the finding. The designation remains recorded as
   `needs-info` with `applied: false`, and the explanation records the fallback. Rule version: `quorum-4`.
3. **Pins-only amendment after reviews.** The rule that an `a/<FND-id>` amendment is allowed only once before quorum
   remains for content changes: after reviews a content amendment could cut the claimed severity under a refutation
   or raise `review_round` to set counted reviews aside. After quorum-many reviews the finding's author may still
   open a **pins-only** amendment that changes only `pins` (for example correcting a mis-pinned code file or adding
   the cited path) and `updated`, leaving the body, `review_round`, title, claim and every other field unchanged.
   The gate (`gate.amendment-after-review`) enforces that diff; the counted reviews stay valid in the same round, the
   finding content hash changes, and the automatic review re-runs against the corrected pins. Decisions or a
   withdrawal still end this route.

`GOVERNANCE.md` and `docs/adr/1002-outcome-rule-interpretations.md` describe the same rule.
