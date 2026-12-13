# PLAN — shrincs.review clean-room build, session 1 (2026-12-10)

Inputs: `/work/spec/01-neutral-spec.md` (01), `02-shrincs-baseline.md` (02), `03-infrastructure.md` (03). Nothing else.
Owner priorities: (1) core public website, (2) task API + what it depends on, (3) CI / GitHub hygiene / infra files.
Integration branch `build/2026-12-10`; checkpoints `ckpt-N` only after `scripts/checkpoint-verify.sh` passes in a fresh clone.

## Architecture (C37, 03 §2.3 A)

Bun workspace monorepo (01 §7.1 layout):

| Package / dir | What | Stack |
|---|---|---|
| `checker/` | Shared library + CLI: record model, loader, front-matter schemas, typed-link validation, content/notification/quote lints, trailer & branch checks, derived status (outcome rule), points, envelope, sanitised Markdown. Also the runnable local checker (REQ-565). | TypeScript |
| `site/` | Static public site built from repo content + an API snapshot. Zero-JS reading pages. | Astro 5 + Tailwind v4 |
| `api/` | Task API (01 §6) | Effect HTTP + SQLite (`node:sqlite`) on Bun |
| `policy/`, `protocol/`, `baseline/`, `governance/`, `tasks/`, `graph/`… | Content and policy records | Markdown + YAML |
| `infra/`, `.github/` (non-workflow) | IaC skeleton, forms, CODEOWNERS | OpenTofu, YAML |

## Work packages

| WP | Scope | Spec sections / REQ IDs | Order | Done when |
|---|---|---|---|---|
| WP0 Skeleton | Workspace, tooling (oxlint, tsc, vitest, playwright 1.65.2), policy files, shared model/loader/snapshot contracts, check scripts | C37, 01 §7.1, REQ-547, REQ-603 | 1 (lead) | `scripts/check-all.sh` passes on skeleton |
| WP1 Checker | Schemas per record type; link rules (§11.3–11.5); acyclicity; pin checks; content lint; REQ-1218 lint; quote limits; trailer/branch/title checks; path rules; outcome rule (§5.11) incl. wait barrier, escalation, supermajority, decisions, withdrawal, rounds; node status; graveyard derivation; points/ledger calc (§9.2); CLI `validate` | REQ-311, 312, 313, 314, 321, 341, 342, 411–413, 541, 563, 565, 576, 711, 1101–1108, 1218, 1319, 5101, 901–909 | 2 (parallel) | vitest suite covering each rule; `bun run validate` clean on repo |
| WP2 Site | All MVP pages of 01 §12: `/`, `/join`, `/swarm/protocol*.txt`, `/findings`, `/findings/<id>`, `/questions`, `/leads`, `/node/<id>`, `/board`, `/activity` (+Atom), `/leaderboards`, `/people/<login>` (+`/people/u<id>` redirect), `/graveyard`, `/baseline`, `/status`, `/audit`, `/orchestrator`, `/about`, `/about/independence`, `/about/governance`, `/about/licenses`, `/data` (content-addressed export); `/learn` placeholder only (LATER) | 01 §12, REQ-501, 503, 1201–1203, 1211, 1213, 1217, 321, 579, 1303, 1314, 605, 702 | 2 (parallel) | Astro build passes; Playwright e2e (JS on and off) over fixture content; axe-free basic a11y checks (landmarks, headings, labels) |
| WP3 Content | `protocol/protocol.txt` v0.1.0 + `protocol/templates/*` (per task kind); `baseline/R0/PIN-R0-*.md` (02 §2.1–2.2), `baseline/CURRENT`, `baseline/THIRD_PARTY.md`; governance roster files; root docs (README, CONTRIBUTING, GOVERNANCE, CONFLICTS, CLEAN-ROOM, SECURITY); graph seed nodes (SPC-/CON-/IMP-); ≥200-slot Day-1 seed task pack | REQ-501–504, 511, 523, 524, 571–574, 1215, 1104, 1319, 1320, 206, 207, 02 §2, §3.3, §4, §7.1 | 2 (parallel) | `bun run validate` clean; ≥200 slots counted by test; pins all 40/64 hex |
| WP4 Task API | Auth (device flow via pluggable GitHub client, tokens, refresh, sessions), tier computation, profile, attention list, leasing (next/claim/heartbeat/extend/release/notes), dispatcher ordering & eligibility & independence, reserve IDs, submissions/receipt time, reports, ledger, admin control, internal HMAC events/quotas/lease verify, idempotency, rate limits, hash-chained audit log, snapshot/export, task import from repo, review-slot synthesis | 01 §6 (all routes), REQ-201–216, 301–303, 401–404, 521–556, 564, 572, 591–596, 601–614, 1312, 1318 | 3 (parallel after WP0) | vitest via `app.request()` per route + lifecycle tests; audit chain verified |
| WP5 GitHub hygiene files | `.github/ISSUE_TEMPLATE/*` (appeal, conflict, bug, config with blank issues off), PR template, `CODEOWNERS`, `DISCUSSION_TEMPLATE/questions.yml`, labels manifest; workflow drafts **only on local branch `local/workflow-drafts`** | REQ-701, 721, 722, 741, 1310, 03 §2.3 D–E | 4 | YAML parses; CODEOWNERS covers REQ-701 paths (test) |
| WP6 Infra skeleton | `infra/` OpenTofu modules per 03 §4.2 (variables, no secrets), README, THREAT-MODEL, runbooks stubs; `hygiene` gate core in checker reused by Lambda wrapper | 03 §2–§5, REQ-1306, 1309, 1321 | 5 | `tofu` not installed → HCL reviewed by structure test only (ADR) |

Not in this session (LATER per 01 §0.2, or owner actions): explainer modules, cross-test harness, proof tracks, orchestrator LLM runtime (only its policy executor if time permits), deploys, DNS, AWS, GitHub settings, Apps, signing.

## Checks that gate a checkpoint

`scripts/check-all.sh`: `bun install --frozen-lockfile` → oxlint → tsc (checker, api) + `astro check` → `checker validate` on the repo → vitest → `astro build` → Playwright (Chromium, JS on and JS off) — run in a fresh clone by `scripts/checkpoint-verify.sh`.

## Parallelism

WP1–WP4 run as subagents in separate git worktrees, each owning its directories; the lead integrates by merge into `build/2026-12-10`, runs the suite and tags checkpoints. Shared contracts (`checker/src/model.ts`, `snapshot.ts`, `derive.ts` signatures, `policy/*.yaml`) change only through the lead.
