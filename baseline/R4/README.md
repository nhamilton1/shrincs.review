# Baseline R4

Cut 2026-12-14 by owner decision ([ADR 0046](../../docs/adr/0046-libshrincs-primary-cross-review-target.md)) to promote **`libshrincs`** — Blockstream Research's handwritten C implementation of WOTS+C with machine-checked Rocq 9.2 functional-correctness (VST) and security (SSProve) proofs (`https://blog.blockstream.com/libshrincs-a-c-implementation-with-a-machine-checked-security-proof`) — to a **Tier-1 primary cross-review target** for the swarm.

`baseline/CURRENT` names **R4**. R0, R1 and R2 stay in `baseline/R0/`, `baseline/R1/` and `baseline/R2/`, unchanged and readable; baselines are immutable (docs/02 §7.1). Everything here is link-and-pin: no upstream file is copied into this repository.

## What changed from R1 and R2

| Change | Pins |
|---|---|
| **`libshrincs` promoted from `tier: component` to `tier: Tier-1` primary cross-review target**: expands `paths` from 2 files to **42 verified file blobs** across the handwritten C library (`include/shrincs.h`, `src/params.h`, `src/wots.c`, `src/thash.*`, `src/sha256.*`, `src/util.*`), the shared Rocq audit surface (`proof/{spec,sha256,contracts,games,schemes,theorem}.v`), the 6-gate audit harness (`proof/audit/*`), core VST and SSProve modules, and `ctgrind`/KAT test harnesses (`test/ctgrind/ctgrind.c`, `test/wots/wots.c`, `test/spec/*`) | `PIN-R4-libshrincs` |
| **SSProve security-proof review tutorial pinned**: branch `tutorial` at `0c572e747430af5a4fa7ddd7d3089fdffeb59d7d` (`docs/SSPROVE_SECURITY_REVIEW.pdf` and 1,102-line `.tex` source linked by the Blockstream Research post; 44 commits behind `main`) | `PIN-R4-libshrincs-tutorial` (new) |
| **8-byte `H_grind` padding update pinned**: open upstream `SHRINCS/libshrincs PR 1` (`hgrind-padding` at `db679c5747bb63d21c9f4e6859b92b4729a0b672`) updating WOTS+C `H_grind` zero padding from 4 bytes (`86cfca6`) to 8 bytes (transcribing `shrincs-bip` `f6ec72bce483`) across C, VST, SSProve and KAT vectors | `PIN-R4-libshrincs-hgrind` (new) |
| **Full-SHRINCS and FXMSS SSProve classical-ROM branch pinned**: upstream branch `ssprove/shrincs-rom` at `8d3798fe60f03e12ad71669e55e1e993d7737029` (referenced in Note 2 of the Blockstream post as the full SHRINCS proof under review, targeting `shrincs-bip` `4fe68e3a68fd`) with 14 headline theorems (`shrincs_fxmss_correct_and_secure`, `shrincs_full_correct_and_secure` and 10 classical-ROM numerical bounds) | `PIN-R4-libshrincs-full` (new) |
| Implementation `bip_window` commits carried forward from R2's audit (`TASK-000304`), and all other 32 pins carried at unchanged commits and verified blobs | 32 pins |

## Primary cross-review lanes at R4

| Lane | Pins | Priority | What cross-review covers at R4 |
|---|---|---|---|
| Spec & reference | `bip`, `bip-impl`, `bip-vectors`, `bip-src` | **primary target** | Normative SHRINCS specification, Python reference algorithms and official test-vector fingerprints. |
| Formal C + Rocq proofs | `libshrincs`, `libshrincs-tutorial`, `libshrincs-hgrind`, `libshrincs-full` | **Tier-1 primary target** | Adversarial audit of the 6 SSProve hash games and `KOTS_vc_game` non-adaptive model against vacuous/broken assumptions; 44-commit tutorial-vs-`main` drift; `86cfca6` (`PIN-R4-libshrincs`) vs `f6ec72b` (`PIN-R4-libshrincs-hgrind`) WOTS+C `H_grind` drift against R4; C vs C++ (`net-node`) vs Rust (`net-wallet`) vs Python (`bip-impl`) differential parity; C99 `[static restrict N]` / failure-buffer / `ctgrind` / CompCert-vs-GCC/Clang TCB boundaries; and cross-review of the 14 full-SHRINCS classical-ROM theorems in `PIN-R4-libshrincs-full` against `PIN-R4-sa` and `PIN-R4-sa-lean-1`/`2`. |
| As deployed: node & wallet | `net-node`, `net-wallet`, `net-miniscript` | **Tier-1 / Tier-2** | Deployed `shrincsnet/bitcoin-dev` C++ verifier, `bdk-dev` Rust signer/state handling, and `rust-miniscript-dev` descriptors. |
| Security analysis & Lean 4 | `sa`, `sa-lean-1`, `sa-lean-2` | primary analysis | Author-side analysis PDFs (classical ROM, QROM reprogramming, ITSR, undetectability) and unmerged Lean 4 drafts, cross-checked directly against `libshrincs` Rocq/SSProve. |

## Earlier work and task continuity

- **Findings, reviews, graveyard records and coverage notes filed against R0 or R1 keep their baseline** and are never invalidated or closed by the re-pin (docs/02 §7.4).
- **Compatible earlier-baseline tasks stay open.** Because R4 leaves all 32 carried pin commits and existing path blobs unchanged (and strictly expands `libshrincs`), `importRepo` keeps open earlier-baseline tasks whose cited pins match their R4 successors' repository, commit and path blobs in `open` state rather than downgrading them to `stale-baseline`.
- **Zero upstream interaction (protocol F4 & F5).** Reading `SHRINCS/libshrincs` at commit-pinned `/blob/` URLs and reading `https://blog.blockstream.com/libshrincs-a-c-implementation-with-a-machine-checked-security-proof` is permitted; zero writes, comments, issues, pull requests, reactions or posts are permitted anywhere outside the `shrincsnet` GitHub organisation (including `SHRINCS/*`, `bitcoin/*` and Delving Bitcoin).
