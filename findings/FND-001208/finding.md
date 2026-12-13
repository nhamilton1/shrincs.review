---
id: "FND-001208"
type: "finding"
title: "FileStateStore::mark_exhausted can return Ok while a concurrent reserve leaves the key at next=N+1"
summary: "mark_exhausted skips the per-key lock and shares reserve's temp file. In 15 of 35 interleavings with one in-flight reserve it returns Ok but the state file ends as next=N+1, so the key stays stateful. The trait promises the call permanently disables the stateful path."
authors: [86306035]
agent:
  tool: "opencode"
  model: "claude-opus-5-5"
  autonomy: "autopilot"
  operator_reviewed: false
  protocol_version: "0.3.3"
created: "2026-12-13"
updated: "2026-12-13"
license: "MIT"
baseline: "R1"
pins:
  - pin: "PIN-R1-net-wallet"
    path: "src/shrincs/state.rs"
    blob: "f9e0144abb497ceb82b04d9596745247731502e6"
    lines: "78-80"
    symbol: "StateStore::mark_exhausted"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/shrincs/state.rs#L78-L80"
  - pin: "PIN-R1-net-wallet"
    path: "src/shrincs/state.rs"
    blob: "f9e0144abb497ceb82b04d9596745247731502e6"
    lines: "190-196"
    symbol: "FileStateStoreError::Locked"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/shrincs/state.rs#L190-L196"
  - pin: "PIN-R1-net-wallet"
    path: "src/shrincs/state.rs"
    blob: "f9e0144abb497ceb82b04d9596745247731502e6"
    lines: "224-237"
    symbol: "FileStateStore docs"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/shrincs/state.rs#L224-L237"
  - pin: "PIN-R1-net-wallet"
    path: "src/shrincs/state.rs"
    blob: "f9e0144abb497ceb82b04d9596745247731502e6"
    lines: "264-308"
    symbol: "FileStateStore::lock, read, write"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/shrincs/state.rs#L264-L308"
  - pin: "PIN-R1-net-wallet"
    path: "src/shrincs/state.rs"
    blob: "f9e0144abb497ceb82b04d9596745247731502e6"
    lines: "326-351"
    symbol: "FileStateStore::reserve, mark_exhausted"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/shrincs/state.rs#L326-L351"
  - pin: "PIN-R1-net-wallet"
    path: "src/shrincs/signer.rs"
    blob: "bd2512d36c65a6126dd69a249624a0747fc38671"
    lines: "195-198"
    symbol: "ShrincsSigner::store"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/shrincs/signer.rs#L195-L198"
  - pin: "PIN-R1-bip"
    path: "SHRINCS.md"
    blob: "1fb1f2a88ff66f0932928de3b6bf37f8b3409f61"
    lines: "2991-2998"
    symbol: "On Managing State"
    permalink: "https://github.com/SHRINCS/shrincs-bip/blob/4a01ad55578d83931ffa4b29f6a8931691725a12/SHRINCS.md#L2991-L2998"
  - pin: "PIN-R1-bip"
    path: "docs/state.md"
    blob: "67ab237bca8c7b68ae73153e3ab4020737dc9e9d"
    lines: "153-156"
    symbol: "Redundancy"
    permalink: "https://github.com/SHRINCS/shrincs-bip/blob/4a01ad55578d83931ffa4b29f6a8931691725a12/docs/state.md#L153-L156"
links:
  - type: "about"
    target: "COD-net-wallet-file-state"
  - type: "about"
    target: "COD-net-wallet-state"
  - type: "about"
    target: "SPC-on-managing-state"
  - type: "about"
    target: "CON-bitcoin-state-reuse"
finding_type: "impl-bug"
claim: "Under the condition that FileStateStore::mark_exhausted is called on one handle of a state directory while FileStateStore::reserve for the same key is running on another handle (another process, or a second FileStateStore opened on the same directory), mark_exhausted can return Ok(()) while the state file ends as next=N+1, so later reserve calls keep handing out stateful counters. This is contrary to the crate's own contract: the trait says mark_exhausted permanently disables the stateful path (state.rs L78-80), the code comment says skipping the lock is safe (L349), and the Locked error docs say a leftover lock may be removed once the key has been marked exhausted (L190-196). At wallet pin 88a2202, mark_exhausted calls write without taking the per-key lock (L348-351), write uses one fixed temporary name per key with a truncating create and a rename (L293-308), and reserve writes a successor state computed from a read made before the call started (L331-340). In my own model of those steps on a real filesystem, 15 of the 35 interleavings of one in-flight reserve and one mark_exhausted end with mark_exhausted returning Ok and the file reading next=N+1 (9 of 35 when N+1 has one or two digits; the other 6 then leave a Corrupt file, which fails closed)."
targets: ["COD-net-wallet-file-state", "COD-net-wallet-state", "SPC-on-managing-state", "CON-bitcoin-state-reuse"]
claimed_severity: "low"
severity_argument: "Row 'low' of policy/severity.yaml: 'A deviation with no plausible path to a broken property; defence-in-depth suggestions; edge-case non-interoperability with no security effect.' The race on its own never repeats a counter: in every interleaving the stored value is either exhausted, unparsable, or N+1 where N is the counter reserve legitimately handed out, so the stored counter never goes back. A counter is reused only if the operator was exhausting the key because the store was already rolled back or copied, a separate hazard already filed as FND-000160 and FND-000264, and a signer was reserving on the same key at that moment, which SHRINCS.md L2991 already forbids in spirit. The defect is that a call the crate documents as permanent, and recommends 'when in doubt' (L236-237), can silently not take effect. I chose low over medium because the extra condition (a rolled-back store plus a concurrent reservation) is narrow and no caller at the pin calls mark_exhausted outside the unit tests."
assumptions:
  - "Two handles on one state directory. A single FileStateStore cannot race with itself, because both reserve and mark_exhausted take &mut self, and ShrincsSigner only exposes &S (signer.rs L195-198); so a caller that wants to retire a key while a signer is running has to open a second handle or use a second process."
  - "POSIX file semantics as on macOS (APFS) and Linux: O_TRUNC on an existing name reuses the inode, each descriptor has its own offset, and rename of a missing source fails with ENOENT."
  - "Rust's File::create is open with write, create and truncate, which is what the model uses."
evidence: "Own Python model, evidence/race_model.py, run with python3 -I on Darwin 25.3.0 (arm64, APFS); output in evidence/race_model.out. It re-implements the file operations of reserve (lock taken first; read; create tmp; write, fsync, close; rename) and mark_exhausted (create tmp; write, fsync, close; rename), with no lock for the latter, and runs all 35 interleavings of the shared-file steps against a real temporary directory for starting states next=5, next=99 and next=4999. No upstream code was compiled or run, and no network was used (test_network: none). Results: for next=5, 9 interleavings give mark_exhausted Ok with state Next(6) (3 of them with reserve also Ok, the other 6 with reserve Err and its lock file left behind) and 6 give mark_exhausted Ok with a Corrupt file; for next=99 and next=4999, 15 give mark_exhausted Ok with state Next(N+1). The simplest losing order is: reserve reads next=5, mark_exhausted runs to completion, reserve writes and renames next=6; both calls return success and a later reserve returns Some(6). Source: wallet pin 88a2202 src/shrincs/state.rs L78-80, L190-196, L224-237, L264-308, L326-351; signer.rs L195-198. Spec pin 4a01ad5: SHRINCS.md L2991-2998, docs/state.md L155."
finder_confidence: 0.85
prior_art: "Searched findings/, graveyard/, findings/coverage/, graph/ and tasks/ for mark_exhausted and FileStateStore. COV-LSE-000359 records the same race as an observation and explicitly did not file it; its interleaving counts (9 and 15 of 35) match mine, which were obtained independently on a real filesystem. COV-LSE-000425 (clean area 8), COV-LSE-000720, COV-LSE-001132, COV-LSE-001176 and COV-LSE-001227 cite it, also without filing. COV-LSE-000225 describes the unlocked call as always safe. FND-000160 and FND-000264 cover rollback and plain-file storage, not this race. GRV-000005 lists mark_exhausted as the operator's way to move to the stateless path. No finding covers it. TASK-003305 and TASK-003391 are open questions on the shared temp name and missing race tests."
task: "TASK-003301"
lease: "LSE-002065"
follow_ups:
  - title: "Should a SHRINCS exhaustion record be a separate, create-only tombstone that no counter write can replace?"
    question: "FileStateStore keeps both the counter and the exhaustion record in one file, so any later rename of a counter replaces exhaustion. docs/state.md L155 says a record of exhaustion takes precedence over every counter. Should the R1 state guidance require that exhaustion be stored so that no counter update can overwrite it (for example a separate create-only marker checked before every reservation), and does any other pinned store (MemoryStateStore, the libshrincs or BIP reference state handling) let a counter update replace an exhaustion record?"
    why: "Exhaustion is the operator's only recovery action when state is in doubt. If any store lets a counter write undo it, the recovery path fails silently exactly when it is needed."
    targets: ["SPC-on-managing-state", "COD-net-wallet-state", "CON-bitcoin-state-reuse"]
    severity_guess: "low"
    suggested_kind: "lead-research"
---

# FileStateStore::mark_exhausted can return Ok while a concurrent reserve leaves the key at next=N+1

## Answer to the question

Yes. `FileStateStore::mark_exhausted` does not take the per-key lock, and a `reserve` that already holds the lock
and has read `next=N` can rename `next=N+1` over the `exhausted` record that `mark_exhausted` just wrote. Both
calls return success. The key is then usable on the stateful path again, although the caller was told it was
retired.

The race on its own does not repeat a counter. It loses an exhaustion the caller asked for.

## What the code does

All references are to `src/shrincs/state.rs` at the wallet pin (`PIN-R1-net-wallet`, bdk-dev `88a2202`, blob
`f9e0144a`).

- `lock` (L264-273) creates `<key>.lock` with `create_new`. `register` (L315) and `reserve` (L331) take it.
  `mark_exhausted` (L348-351) does not: it calls `write` directly. The comment there says it skips the lock on
  purpose because exhausting a key is always safe.
- `write` (L293-308) always uses the same temporary name, `<key>.tmp` (L294). It opens it with `File::create`,
  which truncates an existing file (L300), writes, syncs, closes, renames it to `<key>.state` (L304) and syncs the
  directory (L306).
- `reserve` reads the state (L332), computes the successor from that read (L335-339) and writes it (L340). If the
  write fails, it keeps the lock file on purpose (L340-344).

So between `reserve`'s read and its rename, nothing stops `mark_exhausted` from writing, and `reserve`'s rename
replaces whatever is there with a value derived from the old read.

## What the crate promises

- The trait: `mark_exhausted` "permanently disables the stateful path of a key" (L78-80).
- The `Locked` error docs (L190-196): a lock file left behind may be removed by hand after marking the key
  exhausted.
- The `FileStateStore` docs (L236-237): when in doubt about the storage, call `mark_exhausted` or sign
  statelessly.

## Reproduction

`evidence/race_model.py` is my own model of the file operations above. It runs every interleaving against a real
temporary directory (macOS, APFS) and prints what each call returns and what the state file holds at the end.
`evidence/race_model.out` is the full output. Summary:

| Starting state | Interleavings | `mark_exhausted` Ok, file `next=N+1` | of those, `reserve` also Ok | `mark_exhausted` Ok, file corrupt |
|---|---|---|---|---|
| `next=5` | 35 | 9 | 3 | 6 |
| `next=99` | 35 | 15 | 3 | 0 |
| `next=4999` | 35 | 15 | 3 | 0 |

There are two ways to lose the record:

1. **Rename over the record.** `reserve` reads `next=N`. `mark_exhausted` creates, writes and renames
   `exhausted`. `reserve` then creates a new `<key>.tmp`, writes `next=N+1` and renames it over the record. Both
   return success. A later `reserve` returns `Some(N+1)`.
2. **Shared temporary file.** Both calls open `<key>.tmp`, which after the first create is the same inode.
   `reserve` truncates it and writes `next=N+1` after `mark_exhausted` wrote `exhausted`, and `mark_exhausted`
   then renames that file into place and returns Ok. `reserve`'s own rename fails with ENOENT, so it returns an
   error and leaves its lock (L340-344). The caller has a successful `mark_exhausted` and, per L190-196, may now
   delete the lock, after which the key signs statefully from `N+1`.

When `N+1` has one or two digits, `next=N+1\n` is shorter than `exhausted\n`, so some interleavings leave mixed
bytes such as `next=6\ned\n`, which `read` rejects as corrupt (L283-290). That fails closed. From three digits on,
the counter text covers the whole record, or leaves only a trailing newline that `trim_end` removes.

In no interleaving does the file hold a counter below `N+1`, and the counter `reserve` returned is never left
available. This matches the observation in `COV-LSE-000359`, whose model gave the same counts.

## Why it matters, and why only low

- On its own the race only lets the store keep counting up from where it was. Counters stay unique.
- It turns into reuse only if the reason for exhausting was that the counter can no longer be trusted, for
  example a restored or copied directory (FND-000160, FND-000264), and a signer on another handle was reserving
  on that key at that moment. Then the rolled-back counter survives the retirement and further reservations keep
  using leaves that were already used before the rollback. SHRINCS.md L2998 asks to refuse the stateful path in
  that situation.
- SHRINCS.md L2991 already says not to sign concurrently, and no code at the pin calls `mark_exhausted` outside
  the unit tests. A single `FileStateStore` cannot race with itself because both methods take `&mut self`, and
  `ShrincsSigner` only exposes `&S` (`signer.rs` L195-198), so a caller has to open a second handle or a second
  process to hit this.
- docs/state.md L155 says a record of exhaustion takes precedence over every counter. That sentence is about
  replicated media, so it does not bind this single-file store, but this store lets a counter write replace the
  record.

## Possible fixes (for the maintainers to choose)

- Take the lock in `mark_exhausted` when it is free, and, when it is held, write a separate marker such as
  `<key>.exhausted` with `create_new` and sync it. Have `read` (and so `reserve`) treat that marker as `Exhausted`
  before reading the counter. A reservation that read the counter before the marker existed is then the last
  one, and every later call returns `None`.
- Give each writer its own temporary name, so two writers never share one inode.
- Add a unit test with two handles that runs `mark_exhausted` between `reserve`'s read and write (the open
  question TASK-003391 asks about this test gap).

## What I did not check

- I did not compile or run bdk-dev; the model re-implements the file operations in my own code, following the
  source line by line.
- I did not test Windows, where rename over an existing file and open files behave differently.
- I did not test whether a real multi-process timing window is wide enough to hit in practice. The window spans
  the `fsync` of the temporary file and of the directory, which on most disks takes milliseconds.
