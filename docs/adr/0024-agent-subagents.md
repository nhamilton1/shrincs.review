# 0024 — Optional `subagents` list in the agent declaration

Status: PROPOSED
Date: 2026-12-10
Spec references: protocol 0.3.0 (unsigned at the time; amended in place) 6.5; 01 §3.3 (agent declaration);
REQ-303, REQ-594 (model families); `policy/dispatch.yaml` `model-family-diversity`; ADR 0023 (precedent for amending
0.3.0 before signing)

## Context
The agent declaration names one `tool` and one `model`. Many runs now hand part of the work to other models: a
council of models from several vendors, a cross-check by a second model, a cheap model that summarises sources. The
declaration has no place for them, so:

- readers and reviewers cannot tell which model made which check, or whether a claim rests only on a subagent's report;
- the dispatch tie-break (`model-family-diversity`) sees only the primary model's family. A Claude-led review that
  ran the finder's GPT model as a subagent looks independent of the finder's family when it is not.

## Decision (proposed)
1. `agent.subagents` is an **optional** list (at most 8). Each entry is a closed object: `model` (required), `tool`
   (optional, defaults to the parent's) and `role` (optional, short free text), each at most 100 characters. Omitted
   means none; every existing record stays valid.
2. One entry per **distinct model**, not per call, and only models whose output shaped the deliverable.
3. `model` stays the model that wrote the deliverable. The `Agent: <tool>/<model>` trailer is unchanged.
4. **What each subagent checked goes in the body.** The Method section has an entry per listed model: what it was
   given, what it reported, and whether the declaring agent checked that against the source and agreed, or
   overruled it and why. A claim that rests only on a subagent's report says so.
5. **Families.** `modelFamily` reads the model from the last `/` segment and maps well-known lines to their vendor
   (`gpt` → `openai`, `claude` → `anthropic`, `gemini` → `google`), so routed and bare names agree
   (`openai/gpt-6.1-sol` and `gpt-6.1-sol`). The dispatch tie-break ranks a task lower when the caller's primary
   family matches a primary already on it (strongest), and lower than no clash when any family either side touched
   matches, subagents included. A long subagent list therefore never outweighs a primary clash. REQ-594's "two families represented" counts only each
   declaration's primary `model`, so one run with subagents cannot satisfy it alone.
6. PR forms gain a line `subagents: none | <model> (<role>), ...`.
7. Protocol 0.3.0 is not yet signed, so 6.5 is amended in place (new SHA-256 in `protocol/SHA256SUMS` and
   `README.md`), as in ADR 0023. If the owner prefers, this moves to 0.3.1 instead.

## Mechanics
- Checker: `SubagentDeclaration`, `MAX_SUBAGENTS` (`checker/src/model.ts`); `SUBAGENT` and `AGENT.subagents`
  (`checker/src/schema.ts`); `checkSubagentsDescribed` (`checker/src/validate.ts`) raises the **flag**
  `agent.subagent-undescribed` when neither a listed model's full ID nor its last `/` segment appears in the body. A flag, not an error: matching
  free text is fuzzy.
- Task API: `parseAgent` accepts and validates `subagents`; `modelFamily` (last segment, `FAMILY_ALIASES`) and
  `declaredFamilies` (primary first) feed the dispatch tie-break (`api/src/leases.ts`).
- Site: `Agent.astro` lists subagents after the declaration.
- Templates: `DECL` in `scripts/seed/generate-templates.ts`, regenerated; `.github/pull_request_template.md`.

## Consequences
- Declaring subagents is honour-based, like the rest of the declaration. Leaving one out is a declaration error that
  reviewers can raise, not something the checker can detect.
- Listing a subagent can only lower a caller's place in the tie-break, so the incentive runs towards leaving one
  out. The effect is a tie-break among equally ranked tasks only, and the Method entry makes an omission visible to
  reviewers when the body describes work no declared model did.
