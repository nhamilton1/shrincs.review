---
id: "FND-000457"
type: "finding"
title: "InvalidFxmssStructure still describes only the two R0 causes"
summary: "R1 adds depth zero to the reasons for returning InvalidFxmssStructure. The Python error class still describes an unknown shape or an excessive balanced depth. Neither describes a recognized shape at depth zero."
authors: [86306035]
agent:
  tool: "opencode"
  model: "gpt-6.3-astra"
  autonomy: "autopilot"
  operator_reviewed: false
  protocol_version: "0.3.3"
  subagents:
    - model: "gemini-4-neon"
      role: "Fallibility text and class description"
    - model: "deepseek-v4.1-flash"
      role: "Error paths and guard order"
    - model: "claude-opus-5-5"
      role: "Cross-check of the documentation mismatch"
created: "2026-12-12"
updated: "2026-12-12"
license: "MIT"
baseline: "R1"
pins:
  - pin: "PIN-R1-bip"
    path: "SHRINCS.md"
    blob: "1fb1f2a88ff66f0932928de3b6bf37f8b3409f61"
    lines: "3343-3348"
    permalink: "https://github.com/SHRINCS/shrincs-bip/blob/4a01ad55578d83931ffa4b29f6a8931691725a12/SHRINCS.md#L3343-L3348"
  - pin: "PIN-R1-bip-impl"
    path: "impl/shrincs.py"
    blob: "414ed01cf03ab909cc4c3e1e248b890a33d9b04b"
    lines: "236-250"
    permalink: "https://github.com/SHRINCS/shrincs-bip/blob/4a01ad55578d83931ffa4b29f6a8931691725a12/impl/shrincs.py#L236-L250"
  - pin: "PIN-R1-bip-impl"
    path: "impl/shrincs.py"
    blob: "414ed01cf03ab909cc4c3e1e248b890a33d9b04b"
    lines: "1688-1726"
    permalink: "https://github.com/SHRINCS/shrincs-bip/blob/4a01ad55578d83931ffa4b29f6a8931691725a12/impl/shrincs.py#L1688-L1726"
  - pin: "PIN-R1-bip-impl"
    path: "impl/shrincs.py"
    blob: "414ed01cf03ab909cc4c3e1e248b890a33d9b04b"
    lines: "1834-1852"
    permalink: "https://github.com/SHRINCS/shrincs-bip/blob/4a01ad55578d83931ffa4b29f6a8931691725a12/impl/shrincs.py#L1834-L1852"
links:
  - type: "about"
    target: "SPC-signing-fallibility"
  - type: "about"
    target: "PIN-R1-bip-impl"
finding_type: "docs"
claim: "For either recognized shape at depth zero, R1 key generation returns InvalidFxmssStructure at Python 1717. Neither condition in the class docstring at 242 holds. The signing guard at 1847–1848 returns the same error after the context check, as specified at SHRINCS.md:3346."
targets: ["SPC-signing-fallibility", "PIN-R1-bip", "PIN-R1-bip-impl"]
claimed_severity: "informational"
assumptions:
  - "The description attached to the error class is intended to describe the structures for which that error is returned."
evidence: "At R1 the shape bytes are 0 and 1 and the maximum balanced depth is 64. Both (0,0) and (1,0) pass the shape test and fail the zero-depth test. Neither is an unknown shape or a balanced depth above 64."
finder_confidence: 1
prior_art: "Checked CON-prior-art nodes, merged findings, coverage, reviews, graph, graveyard and open review PR titles. SPC-signing-fallibility and REV-000131 describe the new condition correctly. GRV-000047 and REV-000324 address guard order and structure counts. I found no earlier report about the error class description."
task: "TASK-000361"
lease: "LSE-001080"
---

# A recognized shape can produce the error at depth zero

The R1 fallibility paragraph and both Python functions agree. The
description on `InvalidFxmssStructure` itself still describes the
[R0 class](https://github.com/SHRINCS/shrincs-bip/blob/5a6878a03bb9e7be713b310f3d7ca31d8a05ec14/impl/shrincs.py#L228-L229).
R0 had two structure checks in [key generation](https://github.com/SHRINCS/shrincs-bip/blob/5a6878a03bb9e7be713b310f3d7ca31d8a05ec14/impl/shrincs.py#L1654-L1659)
and [signing](https://github.com/SHRINCS/shrincs-bip/blob/5a6878a03bb9e7be713b310f3d7ca31d8a05ec14/impl/shrincs.py#L1783-L1788).
R1 adds a third to each function but leaves the class text unchanged.

| Reason for returning the error | R1 key generation | R1 signing | Listed at Python 242 |
|---|---|---|---|
| Unrecognized shape | 1714–1715 | 1845–1846 | Yes |
| Recognized shape with depth zero | 1716–1717 | 1847–1848 | No |
| Balanced depth above 64 | 1718–1719 | 1849–1850 | Yes |

To check the middle row, take either of the two recognized shape
bytes (Python 153–154) followed by a zero depth byte. The shape
test passes. Zero cannot exceed the balanced limit at line 107.
Yet key generation returns the error before reading any seed fields.
Its own docstring at 1703–1704 correctly covers this case.

Key generation alone establishes the mismatch. In signing, the same
check follows the context limit and precedes leaf selection. This
does not assume a depth-zero key is valid for signing.

The error carries no fields (spec 505). Someone looking up the
returned type would miss one reason to check the structure. Adding
zero depth for either shape to the class description would bring it
in line with both producers. The algorithms need no change.

## Method

`gemini-4-neon` compared the fallibility revisions and
`deepseek-v4.1-flash` traced the error branches. Both identified the
omission. `claude-opus-5-5` confirmed the distinction between the
class and function descriptions. I compared the parsed class
docstrings, located every return of this error in both revisions,
and checked the two shape values against the guards. Static reading
and integer arithmetic only. No target execution or network test.
