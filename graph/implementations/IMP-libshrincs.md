---
id: "IMP-libshrincs"
type: "implementation"
title: "libshrincs C implementation and Rocq proofs of the WOTS+C leaf"
summary: "Primary Tier-1 C library and machine-checked Rocq 9.2 VST + SSProve proofs for the SHRINCS WOTS+C one-time signature leaf (at spec commit 86cfca6, with companion tutorial and 8-byte H_grind pins)."
authors: [6456095]
agent:
  tool: "antigravity"
  model: "gemini-4-carbon"
  autonomy: "supervised"
  operator_reviewed: true
  protocol_version: "0.3.5"
  guardrail_encountered: false
created: "2026-12-10"
updated: "2026-12-14"
baseline: "R4"
pins:
  - pin: "PIN-R4-libshrincs"
    path: "include/shrincs.h"
    blob: "4bc913ecbd1736eea08ae8ceeab3914a96859f0d"
    lines: "48-79"
    symbol: "shrincs_wots_c_pubkey_gen; shrincs_wots_c_sign; shrincs_wots_c_pubkey_from_sig"
    permalink: "https://github.com/SHRINCS/libshrincs/blob/e33b4a62a686330f68b043e1c75ff70deeb8db71/include/shrincs.h#L48-L79"
  - pin: "PIN-R4-libshrincs"
    path: "src/wots.c"
    blob: "d0db3c28eadc26b2223f9b7ed020b97979503176"
    lines: "43-250"
    symbol: "shrincs_wots_c_pubkey_gen; shrincs_wots_c_sign; shrincs_wots_c_pubkey_from_sig"
    permalink: "https://github.com/SHRINCS/libshrincs/blob/e33b4a62a686330f68b043e1c75ff70deeb8db71/src/wots.c#L43-L250"
  - pin: "PIN-R4-libshrincs"
    path: "proof/theorem.v"
    blob: "f74d3d145ed4472a9127cd96f5d20d1e9fabb43e"
    lines: "32-87"
    symbol: "shrincs_correct_and_secure; sha256_c_correct"
    permalink: "https://github.com/SHRINCS/libshrincs/blob/e33b4a62a686330f68b043e1c75ff70deeb8db71/proof/theorem.v#L32-L87"
links:
  - type: "cites"
    target: "PIN-R4-libshrincs"
    note: "primary C + Rocq WOTS+C pin (ADR 0046)"
  - type: "cites"
    target: "PIN-R4-libshrincs-tutorial"
    note: "SSProve security-proof review tutorial linked by the Blockstream announcement"
  - type: "cites"
    target: "PIN-R4-libshrincs-hgrind"
    note: "open upstream PR 1 porting 8-byte H_grind zero padding"
  - type: "implements"
    target: "SPC-wots-c"
    note: "WOTS+C leaf at BIP commit 86cfca6 (4-byte H_grind padding on main; 8-byte in PIN-R4-libshrincs-hgrind)"
  - type: "implements"
    target: "SPC-shrincs-md"
    note: "WOTS+C leaf component of SHRINCS"
  - type: "cites"
    target: "CON-formal-verification-map"
sources:
  - url: "https://blog.blockstream.com/libshrincs-a-c-implementation-with-a-machine-checked-security-proof"
    accessed: "2026-12-14"
license: "MIT"
---

# libshrincs C implementation and Rocq proofs of the WOTS+C leaf

Promoted at R4 (ADR 0046) to a **Tier-1 primary cross-review target**. `SHRINCS/libshrincs` is a handwritten C library modeled on Bitcoin Core's `libsecp256k1` review style (`include/shrincs.h`, `src/wots.c`, `src/thash.c`, `src/sha256.c`, `src/util.c`), coupled to ~22,300 lines of Rocq 9.2 proofs bridging Princeton's Verified Software Toolchain (VST) and SSProve across a shared functional specification (`proof/spec.v`, `proof/sha256.v`).

- **Repository:** `SHRINCS/libshrincs` `main` at `e33b4a62a686330f68b043e1c75ff70deeb8db71` (`PIN-R4-libshrincs`)
- **Companion pins:** `PIN-R4-libshrincs-tutorial` (`0c572e74`, `docs/SSPROVE_SECURITY_REVIEW.pdf`), `PIN-R4-libshrincs-hgrind` (`db679c57`, open `SHRINCS/libshrincs PR 1` updating `H_grind` padding to 8 bytes) and `PIN-R4-libshrincs-full` (`8d3798fe`, `IMP-libshrincs-full`, full-SHRINCS classical-ROM branch)
- **Family:** A; review tier: **Tier-1**; BIP window: `86cfca6ddcf79da87cd9a6d0ddc388cf43176b95` (185 commits behind `4a01ad5`)
- **Upstream license:** `MIT` (Copyright 2026 `remix7531`; co-authored with Jonas Nick)
- **Constant-time posture:** `constant_time_claim: false` at the Rocq/VST theorem boundary (Clight functional correctness only); `test/ctgrind/ctgrind.c` exercises Valgrind secret-independence on `sk_seed` for keygen and signing at one tree coordinate.

Nothing from this implementation is copied into this repository.
