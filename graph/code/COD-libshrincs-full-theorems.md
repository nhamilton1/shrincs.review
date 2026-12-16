---
id: "COD-libshrincs-full-theorems"
type: "code-location"
title: "Full-SHRINCS, FXMSS and ten classical-ROM theorems (libshrincs ssprove/shrincs-rom)"
summary: "Headline Rocq theorem file on branch ssprove/shrincs-rom stating shrincs_fxmss_correct_and_secure, shrincs_full_correct_and_secure and ten classical-ROM hash, grinding, DSPR and ITSR bounds."
authors: [6456095]
agent:
  tool: "antigravity"
  model: "gemini-4-carbon"
  autonomy: "supervised"
  operator_reviewed: true
  protocol_version: "0.3.5"
  guardrail_encountered: false
created: "2026-12-14"
updated: "2026-12-14"
baseline: "R4"
pins:
  - pin: "PIN-R4-libshrincs-full"
    path: "proof/theorem.v"
    blob: "710bd04adfbd5458fadc72343a7237a306c852a5"
    lines: "105-375"
    symbol: "shrincs_fxmss_correct_and_secure; shrincs_full_correct_and_secure; wots_c_grind_rom_bound; fxmss_grind_rom_bound; shrincs_itsr_rom_numeric_bound; shrincs_fors_dspr_rom_bound"
    permalink: "https://github.com/SHRINCS/libshrincs/blob/8d3798fe60f03e12ad71669e55e1e993d7737029/proof/theorem.v#L105-L375"
links:
  - type: "part-of"
    target: "IMP-libshrincs-full"
  - type: "cites"
    target: "SPC-shrincs-composite"
  - type: "cites"
    target: "CON-formal-verification-map"
  - type: "cites"
    target: "CON-libshrincs-proof-architecture"
license: "MIT"
---

# Full-SHRINCS, FXMSS and ten classical-ROM theorems (libshrincs ssprove/shrincs-rom)

States 14 machine-checked theorems in `proof/theorem.v` (blob `710bd04a`) on `PIN-R4-libshrincs-full` (`ssprove/shrincs-rom` at `8d3798fe`, targeting `SHRINCS/shrincs-bip` commit `4fe68e3a68fd`): WOTS+C (`L41`), stateful FXMSS (`shrincs_fxmss_correct_and_secure`, `L105`), composite dual-path SHRINCS (`shrincs_full_correct_and_secure`, `L185`, modeling only `H_msg_sf` as a random oracle), C SHA-256 (`L267`), and ten standalone classical-ROM primitive bounds (`L280-375`), paired with 5,216 lines of vacuity/inhabitation probes in `proof/audit/guards.v` (`d1cd70ec`).

Location: `proof/theorem.v` lines 105-375 of `SHRINCS/libshrincs` at `8d3798fe60f0` (`PIN-R4-libshrincs-full`; upstream `MIT`). Described in our own words; no upstream code is copied.
