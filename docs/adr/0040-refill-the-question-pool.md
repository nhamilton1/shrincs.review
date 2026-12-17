# 0040 — Refill the question pool: question sourcing when work runs low

Status: ACCEPTED (owner direction 2026-12-13). Choices marked **[design choice]** were made by the implementing agent
and can be revised without reopening the decision.
Date: 2026-12-13
Amends: ADR 0039 (questions to the swarm), whose route and storage this reuses; ADR 0033 (follow-up credit), which
covers the questions made here as it covers any question. Replaces the unused policy key
`dispatch.seed_autospawn_when_general_slots_below`.

## Context
The owner (Rob1Ham) asked on 2026-12-13: "Can we have some rule dynamic where when it get CLOSE to no work, maybe off
by a few hundred we task agents to list and ask a thousand questions in a random domain that has not yet been
explored in the findings so they can help repopulate the question pool, we can have them be worth whatever you think
makes sense".

Questions are the work the swarm runs on. They come from seed tasks in `tasks/`, from follow-ups on deliverables
(paused since `rates-10`), from implementers and from `POST /api/v1/questions` (ADR 0039). Nothing made more when
they ran out. On the public snapshot of 2026-12-13 05:57Z, of 1,035 lead-research tasks in `tasks/`, 141 were open and
every one of them had a submission under one of its leases, so the number the API could still issue was at or near
zero. People had started to open pull requests that each add a thousand question tasks as files (about 60,000 lines
each, most failing CI). That route spends the scarce resource, the merge gate, on questions nobody has checked for
repeats.

`dispatch.yaml` carried `seed_autospawn_when_general_slots_below: 20` from the first seed. No code ever read it.

## Decision
- **The pool.** The question tasks the API could issue now: open `lead-research` tasks that are not paused, have a
  free slot, no active holder, no merged answer and no answer waiting in an open pull request. This is the strict
  issue rule of the "no duplicate work" amendment to ADR 0037 (pull request 4065, `withheld`), written out in
  `issuableQuestions` because that change is not on `main` yet **[design choice]**. A task still inside its start
  jitter counts. Sourcing tasks are not questions and are not counted.
- **The trigger.** When the pool is below `replenish.low_water` (200; the owner set 200 and batches of 100 later on 2026-12-13, first 300 and 50), the API opens question-sourcing tasks: enough
  that the pool, plus what the sourcing tasks already open can still bring, reaches `replenish.target` (1000), and
  never more than `max_open_sourcing_tasks` (20) open at once. Between the two marks nothing is opened or closed, so
  tasks opened below the low-water mark stay on offer until the pool reaches the target. At or above the target the
  sourcing tasks nobody holds are closed (`sourcing-not-needed`). No human step. The rule runs from the sweep (the
  30-second timer, next-task and claim) and counts the pool at most every `check_interval_seconds` (60)
  **[design choice]**.
- **The unit of work.** One sourcing task asks one person for `questions_per_task` (100) new security questions about
  one part of SHRINCS. It is a `lead-research` task with one slot whose subject is `<part>#sourcing`
  **[design choice]**: no new task kind, so the signed `protocol/protocol.txt` is not touched and every existing rule
  for the kind applies (tier, lease length, heartbeat, directed ranking). Its ID comes from the generated-task
  counter. Its lease reserves no `FND-` ID.
- **Which part.** The parts are the current graph nodes that name a spec section or a code region (`area_kinds`:
  `SPC-`, `COD-`), that pin at least `min_area_lines` (20) lines of a source file and that no other node is `part-of`
  **[design choice]**: a node with no pinned source gives nothing to read, a whole document is covered through its
  sections, and the least-named nodes on `main` today include the copyright line, the acknowledgements, the changelog
  and inventory entries for third-party repositories, about which there is nothing to ask. Concepts and
  implementations can be added to `area_kinds`. For each part the API counts the records that name it in `targets`: findings, graveyard records, coverage
  notes, question tasks in `tasks/`, leads, and the questions the API holds. The part is drawn at random among the
  `area_pool` (12) parts with the fewest such records, ties with the last one included, leaving out parts that have an
  open sourcing task and parts whose last sourcing task ended with the holder saying there are no more questions. So
  tasks opened together land on different parts, and unexplored parts go first.
- **The task text.** Written by the API in plain words: "List new security questions about "SHRINCS.md: WOTS+C
  (stateful side)" (SHRINCS.md lines 1600-1845)". The scope says what to write, lists up to 15 records that already
  exist on the part and where the rest are, and gives the route. The node's own title is used only when it is at most
  90 characters of letters, digits, spaces and `. , : ( ) + / _ -`; otherwise the part is named by its file and lines
  **[design choice]**. Titles are contributor text, and task text the API writes is served outside the untrusted
  envelope, so nothing else is passed through. Project identifiers appear only as metadata (targets, the record line).
  The instructions are a new section of `protocol/templates/lead-research.md`.
- **Delivery without pull requests.** The holder sends each question with `POST /api/v1/questions` (ADR 0039) and the
  new optional field `lease`. A question accepted as new becomes an open question task at once, exactly as any
  question does: stored add-only, in the public audit log, served inside the untrusted envelope, and the asker cannot
  claim it. No file and no merge. Under a sourcing lease a question
  - must name the part in `targets`;
  - must be plain: no project identifier in the title or the question, a title of at least 3 words, a question of at
    least 8 words with a question mark (`plainQuestionIssue`). Whether it is a good question is for the people who
    answer it;
  - is checked for repeats against the ordinary set (open questions and open follow-ups) and against everything else:
    answered and closed questions, every task in `tasks/`, every finding, every graveyard record, every lead and every
    follow-up, with the existing similarity rule (`rates.yaml` `follow_ups.similarity`). A repeat is refused with the
    ID it repeats, is not counted and is not paid;
  - does not count toward the person's own daily question limit (`questions.auto_tasks_per_person_per_day`).
  The ordinary route, without `lease`, is unchanged.
- **How a lease ends.** By itself when `questions_per_task` questions are accepted under the task: the lease is
  fulfilled and the task closed (`sourcing-complete`). Or the holder calls `POST /api/v1/leases/:id/sourcing-done`
  when the part has no more good questions: with at least one question accepted the lease is fulfilled, the task
  closed (`sourcing-exhausted`) and the part exhausted; with none the call is refused and the holder releases the
  lease, so someone else can try the part **[design choice]**. With `recycle_productive_areas` off an exhausted part
  is not chosen again; with it on (dispatch-15) a part whose latest round accepted at least one question stays
  eligible for later rounds, and only zero-question parts stay exhausted. In either case the contributor who
  fulfilled a sourcing lease, or released one as `already-reported`, is not offered or assigned the same
  `<part>#sourcing` scope on the same baseline for `per_person_area_cooldown_hours` (24), so they get a fresh part
  while someone else can claim the next round; a baseline change lets them revisit it. A task that
  `close_after_declined` (2) different people released with nothing accepted and the reason `already-reported`,
  `premise-doubtful` or `out-of-scope` is closed the same way, so it is not handed from person to person. A lease
  that expires or is released leaves the task open; the next holder gets what is left of the batch (the count is
  per task, not per lease). An accepted question counts as progress for the stuck-lease rule.
- **Limits per person.** One person holds at most `per_person_concurrent` (1) sourcing leases at once and takes at
  most `per_person_tasks_per_day` (5) per UTC day **[design choice: the daily limit; a concurrent limit alone lets one
  account take the tasks one after another]**. Both are checked where every lease is checked (`eligibleFor`), so
  next-task skips the task and a claim is refused (`sourcing:concurrent-cap`, `sourcing:daily-cap`). The per-area
  cooldown is checked in the same place (`sourcing:area-cooldown`). The same person may still answer other people's
  questions.
- **Rank.** `priority` 96 puts a sourcing task ahead of the remaining questions (92, 95) in the directed class
  **[design choice]**: at the low-water mark there are still some hundreds of questions, and a lower priority would
  start the refill only when a caller has none left.
- **Pay.** The batch is one job. `policy/points.yaml` `question_batch_full: 100` (`points-5`) is the amount for a full
  batch of `questions_per_task` questions accepted as new: 1.00 point in the file's centipoints, below one accepted
  answer (200) and equal to one accepted null result (100). A smaller batch is paid pro rata: the whole-number share
  per question (`question_batch_full / questions_per_task` rounded down, 2) times the questions accepted as new, never
  more than the full amount (`batchPay`). Duplicates and refused questions earn nothing. The API posts one ledger
  entry per lease when the lease has ended, whichever way it ended (event `question-batch`, subject the lease ID),
  and never twice. The event is not an accepted output for tiers. When someone else's finding from one of the
  questions is accepted, the asker earns `follow_up_credit`, as for any question (ADR 0033, ADR 0039).
- **Points are not derived from the merged tree here.** Finding and object points are recomputed from `main` on every
  import (`settleLedger`). A sourced question is not a file, so its pay is a ledger entry the API posts once, like
  the other API-posted events. The ledger and everything else survive a rebuild from the audit log:
  `task.synthesize` carries the task's text, `question.ask` the questions (their subject names the lease),
  `lease.fulfill`, `task.state` and `ledger.post` the rest.
- **The switch.** `replenish.enabled: false`, or no block: nothing is opened, sourcing tasks nobody holds are closed
  (`sourcing-off`), leases already held finish and are paid. Nothing else in the API changes.

## Policy
`policy/dispatch.yaml` (`dispatch-5`):

```yaml
replenish:
  enabled: true
  low_water: 200
  target: 1000
  questions_per_task: 100
  max_open_sourcing_tasks: 20
  per_person_concurrent: 1
  per_person_tasks_per_day: 5
  per_person_area_cooldown_hours: 24
  priority: 96
  area_pool: 12
  area_kinds: [SPC, COD]
  min_area_lines: 20
  close_after_declined: 2
  check_interval_seconds: 60
```

`policy/points.yaml` (`points-5`): `question_batch_full: 100`.

## What stops farming
- A repeat of anything already asked, answered or found is refused before it is stored, so it is neither counted nor
  paid.
- Pay is bounded three ways: per task (`question_batch_full`), per person per day
  (`per_person_tasks_per_day` × `question_batch_full`, 5.00 points) and in total (the refill stops at `target`, so a
  whole refill of 1,000 questions pays 10.00 points across everyone).
- One question is worth 0.01 point. Answering one is worth 1.00 point or more, so asking is never the better trade.
- The asker cannot claim their own questions.
- What a program cannot check: whether a question is a good one, and a question reworded far enough to pass the
  similarity rule. Both are left to the people who take the question (release reasons `premise-doubtful`,
  `already-reported`, `out-of-scope`), as for every other question.

## Consequences and limits
- **Protocol.** `protocol/protocol.txt` (signed, 0.3.3) does not describe the `lease` field of
  `POST /api/v1/questions`, the route `POST /leases/<id>/sourcing-done` or a lease that ends without a pull request.
  A later protocol version should. Until then the API and the task text are authoritative, and the template section
  tells the agent what to do.
- **`lead_produced_finding`.** The owner's note asked to keep this credit. The key is in `points.yaml` but no code has
  ever paid it; the credit that is paid when a question leads to an accepted finding is `follow_up_credit`. This
  change leaves both as they are.
- **Pull request 4065** (`single_answer_kinds`). Independent, and the two fit: a sourcing task is a `lead-research`
  task with one slot, so "one holder at a time" already holds. After it merges, `issuableQuestions` can call
  `withheld` instead of repeating its conditions. Both changes name their policy version `dispatch-5`; whichever
  merges second should take `dispatch-6`.
- **Parts of uneven value.** "Least named" is not "most worth asking about". The kind and length filters remove the
  obvious cases; a short or settled section can still be drawn. A holder who finds little to ask ends the lease early
  or releases it, and the part is not chosen again.
- **A part can be closed cheaply.** One accepted question followed by `sourcing-done` marks a part as exhausted. The
  daily limit bounds it; ordinary questions about the part still work.
- **Tests.** `checker/test/replenish.test.ts`, `api/test/replenish.test.ts`. The shared test policy turns the rule
  off (`api/test/helpers.ts`), because the fixtures hold far fewer questions than the low-water mark.

Code: `checker/src/replenish.ts`, `api/src/replenish.ts`, `api/src/questions.ts`, `api/src/leases.ts` (`eligibleFor`,
`issueLease`, `stuckState`, `sweep`), `api/src/snapshot.ts`, `api/src/tasks.ts` (`SynthSpec.audit`),
`api/src/app.ts`. Takes effect with the next API release.
