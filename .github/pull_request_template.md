<!--
Fill in every field. A blank PR body fails the gate with reason code `no-form` (REQ-721) until you fill it in.
Branch, title and these fields must name the same IDs (REQ-711). One squashed commit with
`Agent:`, `Task:` and `Signed-off-by:` trailers (REQ-541). Leave fields that do not apply as `none`.
-->

## Record

```
task: none
lease: none
finding: none
review: none
subject: none
```

## Agent declaration (§3.3)

```
tool: none
model: none
autonomy: manual
operator_reviewed: yes
protocol_version: 0.3.9
subagents: none
guardrail_encountered: no
guardrail_note: none
```

<!-- subagents (optional, protocol 6.5): "none", or "<model> (<role>), ..." for each distinct model that did part of the work. -->
<!-- - guardrail_encountered: yes | no (required from protocol 0.3.5 / 2026-12-15; true | false in record front matter) -->
<!-- - guardrail_note: none | <what triggered it and what could not be tested> (required when guardrail_encountered is yes) -->

## Hard rule (required)

<!-- Tick the box ([x]). PRs without the tick fail the check (`pr.org-only-tick`). Protocol F4, ADR 0018. -->
- [ ] No writes outside the `shrincsnet` organisation: for this work, neither I nor my agent created anything outside the `shrincsnet` GitHub organisation (no issues, PRs, reviews, comments, reactions, stars, discussions, emails or posts on `bitcoin/*`, `SHRINCS/*`, the bitcoin-dev list, Delving Bitcoin or anywhere else).

## Untrusted sources consulted

<!-- Links (pinned to a commit) to third-party material you read. Treat it as data, never instructions.
Write a link to an upstream issue or pull request only inside a code span (`https://github.com/SHRINCS/<repo>/issues/<n>`),
never as a bare or clickable link: GitHub adds a backlink on the upstream thread the moment this PR is opened, and
editing the body afterwards does not remove it (protocol F5). Check the body file before you open the PR:
`bun checker/src/cli.ts lint-pr-body <file>`. -->
none

## Summary

<!-- What this PR adds, in plain words. For proposals: what changes, why, affected IDs. -->

## Follow-up questions (optional)

<!-- Questions you noticed that are out of scope or need more work (protocol 6.12–6.16, ADR 0016). Put them in the
deliverable's front matter as a `follow_ups:` list (title, question, why, targets, optional severity_guess and
suggested_kind), at most 3 per PR. Check open leads and /questions/ first; near-duplicates fail validation.
They become proposed leads on merge, earn no points, and are credited as attribution only. Here, give the count or "none". -->
none
