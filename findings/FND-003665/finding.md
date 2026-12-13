---
id: "FND-003665"
type: "finding"
title: "With signetblocktime=150, a node without this branch rejects block 4032; the guide says it follows the chain"
summary: "doc/p2mr-pqc.md says a node without the branch follows a P2MR signet, next to a config with signetblocktime=150. Bitcoin Core 32.1 has no such option, retargets every 2016 blocks, not 8064, and so rejects block 4032 with bad-diffbits. The P2MR and Tripwire rules are a soft fork."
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
  - pin: "PIN-R1-net-node"
    path: "doc/p2mr-pqc.md"
    blob: "3b020bd70810c933a4b8315e2915e1bd0ffa10ea"
    lines: "222-238"
    symbol: "Running a signet with it"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/doc/p2mr-pqc.md#L222-L238"
  - pin: "PIN-R1-net-node"
    path: "src/chainparams.cpp"
    blob: "bd45bd37a4cd259f6d081c286c6cfaf9fe4b66a7"
    lines: "123-133"
    symbol: "ReadSigNetArgs (-signetblocktime)"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/chainparams.cpp#L123-L133"
  - pin: "PIN-R1-net-node"
    path: "src/kernel/chainparams.cpp"
    blob: "485b51301810b5da4cb362e265fe582821df3d91"
    lines: "521-522"
    symbol: "SigNetParams nPowTargetTimespan / nPowTargetSpacing"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/kernel/chainparams.cpp#L521-L522"
  - pin: "PIN-R1-net-node"
    path: "src/consensus/params.h"
    blob: "2ef4a7cfca90de08e21ca1e8d2de9c5583b8f07a"
    lines: "140"
    symbol: "Consensus::Params::DifficultyAdjustmentInterval"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/consensus/params.h#L140"
  - pin: "PIN-R1-net-node"
    path: "src/validation.cpp"
    blob: "eba2764918c84faf84d79da5546a1df8e25420a5"
    lines: "4155-4157"
    symbol: "ContextualCheckBlockHeader (bad-diffbits)"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/validation.cpp#L4155-L4157"
  - pin: "PIN-R1-net-node"
    path: "src/script/interpreter.cpp"
    blob: "2f3989308d270872db9e1c869b9084d232eb8925"
    lines: "2299-2305"
    symbol: "VerifyWitnessProgram (unknown witness programs)"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/script/interpreter.cpp#L2299-L2305"
links:
  - type: "about"
    target: "SPC-net-node-p2mr-signet"
  - type: "about"
    target: "IMP-net-node"
  - type: "about"
    target: "TASK-003291"
finding_type: "docs"
claim: "On a custom signet configured as doc/p2mr-pqc.md lines 227-233 show (signetblocktime=150), a node without this branch (Bitcoin Core 32.1, which has no -signetblocktime and fixes signet spacing at 600 s) computes a retarget at height 4032 that the branch does not make, and rejects that block with bad-diffbits, contrary to lines 235-238, which say such a node follows the chain."
targets: ["SPC-net-node-p2mr-signet", "IMP-net-node"]
claimed_severity: "informational"
severity_argument: "Documentation error under the informational row of policy/severity.yaml. Only a stock node is affected: it stops at height 4031 and keeps no wrong state. No signature, key or P2MR rule is affected, and upgraded nodes agree with each other. The low row (edge-case non-interoperability with no security effect) could also be argued; I take the lower level."
assumptions:
  - "Node without this branch means Bitcoin Core 32.1 (the release the branch is built on), started with the same -signetchallenge and without `-signetblocktime` or `-testactivationheight=p2mr@...`, options it does not have."
  - "The signet uses signetblocktime=150, as the guide's sample config and the live SHRINCSNET network (network_info: signetblocktime 150) do."
  - "Blocks 2016 to 4031 average less than about 600 s. Over blocks 1 to 2015 the live chain averaged about 110 s."
evidence: "Static: node pow.cpp is byte-identical to Bitcoin Core 32.1 pow.cpp (same git blob 9a9f4e58), and the only consensus-parameter difference in the signet constructor is nPowTargetSpacing = options.pow_target_spacing.value_or(600). Executed: evidence/retarget_harness.cpp links the node's own libbitcoin_common (GetNextWorkRequired, CChainParams::SigNet) and compares spacing 600 with 150 on a header chain using real SHRINCSNET timestamps (evidence/chain-data.txt). Output (evidence/harness-output.txt): interval 2016 vs 8064; height 2016 matches (0x1e0377ae); height 4032 needs 0x1e00ddeb under spacing 600 but carries 0x1e0377ae; same at 110 and 599 s per block; no mismatch at 601 s."
finder_confidence: 0.9
prior_art: "Searched findings, graveyard, coverage and graph on origin/main (f8c3328f) and project PRs for signetblocktime, retarget, DifficultyAdjustmentInterval, bad-diffbits, unupgraded and 'without this branch'. COV-LSE-000217 and COV-LSE-000391 check that -signetblocktime is validated and record the 8064-block interval; GRV-000287 lists it in an option matrix and asks about the message start. None compares the retarget schedule with a stock node. No earlier answer to TASK-003291 exists."
task: "TASK-003291"
lease: "LSE-004574"
---

## What the text says

The node's design document, `doc/p2mr-pqc.md` lines 222-238 ("Running a signet with it"), gives a sample configuration that includes `signetblocktime=150` ("a block every 150 seconds"). It then says that a node without this branch does not enforce the rules but "follows the chain as long as the miners enforce them, which is what makes this a soft fork".

## The issue

This is about the SHRINCSNET node, not the SHRINCS scheme. `signetblocktime` is a chain setting added by this branch; Bitcoin Core 32.1 does not have it and always uses 600 seconds per block on signet. The difficulty interval is two weeks divided by the block time, so a Bitcoin Core node retargets every 2,016 blocks while the branch with 150 seconds retargets every 8,064. At height 4,032 the Bitcoin Core node demands a target four times harder than the block carries and rejects it as `bad-diffbits`. The P2MR and Tripwire rules themselves are a soft fork; the block time setting is not. Read narrowly, the sentence says only that a node without this branch does not enforce the P2MR rules. But it follows directly after a sample configuration that includes `signetblocktime=150`, marked optional, so a reader would expect a stock node to follow that configuration too.

## Does it matter

Nothing is unsafe. A Bitcoin Core node pointed at SHRINCSNET, which runs with 150 seconds, syncs to height 4,031 and stops there. The tip was 2,563 on 2026-12-13, so this would first happen in about two and a half days. Severity: informational.

## What would fix it

Qualify the sentence: a node without this branch follows the chain only if the network keeps the default 600-second block time; with `signetblocktime` set, every node needs this branch with the same value.

## Words I introduce

- "stock node": Bitcoin Core 32.1 without this branch; the document says "a node without this branch".
- "retarget": the difficulty adjustment every interval of blocks; the code says "difficulty adjustment interval".

# Details

## The full question, answered in parts

The task asks whether an unupgraded Bitcoin Core node stays in sync on a SHRINCSNET chain after P2MR and the Tripwire activate. Three parts, two of them fine.

### 1. P2MR outputs and spends (fine, static check)

An unupgraded node treats `OP_2 <32 bytes>` as an unknown witness program. In Bitcoin Core 32.1 `VerifyWitnessProgram` returns true for it unless the policy flag `SCRIPT_VERIFY_DISCOURAGE_UPGRADABLE_WITNESS_PROGRAM` is set, which block validation never sets. The branch keeps that same fall-through for v2 when `SCRIPT_VERIFY_P2MR` is off (node excerpt, `src/script/interpreter.cpp` lines 2299-2305):

```cpp
    } else {
        if (flags & SCRIPT_VERIFY_DISCOURAGE_UPGRADABLE_WITNESS_PROGRAM) {
            return set_error(serror, SCRIPT_ERR_DISCOURAGE_UPGRADABLE_WITNESS_PROGRAM);
        }
        // Other version/size/p2sh combinations return true for future softfork compatibility
        return true;
    }
```

The 520-byte element limit (`MAX_SCRIPT_ELEMENT_SIZE`) is applied only while executing witness v0 scripts and tapscript; an unknown witness program is never executed, so a 5,974-byte or 6,000-byte item is not checked. Witness sigops are counted only for v0 (`WitnessSigOps`, interpreter.cpp line 2432 onward), and the branch does not change `MAX_BLOCK_WEIGHT` (4,000,000) or `MAX_BLOCK_SIGOPS_COST` (`src/consensus/consensus.h` lines 15-17). Every P2MR rule only removes spends the old node would accept. I did not run a stock node against such blocks.

### 2. The Tripwire (fine, static check)

Tripping adds `SCRIPT_VERIFY_P2MR_ECC_DISABLED`, which only makes more 0xc4 spends invalid (`src/validation.cpp` lines 2511-2518, 2628-2646). The marker coin is a local UTXO-set entry with script `OP_FALSE` at an outpoint no transaction creates; no block needs it to exist for validity, so the old node's lack of it changes nothing it accepts. Blocks after a trip are a subset of what the old node accepts.

### 3. The block time (not fine: this finding)

The node's signet constructor (`src/kernel/chainparams.cpp` lines 521-522):

```cpp
        consensus.nPowTargetTimespan = 14 * 24 * 60 * 60; // two weeks
        consensus.nPowTargetSpacing = options.pow_target_spacing.value_or(10 * 60);
```

Bitcoin Core 32.1 (`src/kernel/chainparams.cpp` line 514 at tag `v32.1`, commit `f0de87f040621468b956f01f526a43a010310501`, git blob `a0718333709efc09de22c99d299cf90195195d71`) has `consensus.nPowTargetSpacing = 10 * 60;` there, and its `src/chainparams.cpp` (blob `bab4384841444175994666ecfe26649b7ee2c958`) and `src/chainparamsbase.cpp` (blob `f62e455fac45a2aa924d46ee20c1bc7e5e09eced`) contain no `signetblocktime`. `pow.cpp` is identical in both (blob `9a9f4e58178b82a6741b4f5a2a8c0ef02f89d0c7`). The diff of the two `kernel/chainparams.cpp` files has only the P2MR deployment and Tripwire script lines and this one spacing line.

`DifficultyAdjustmentInterval()` is `nPowTargetTimespan / nPowTargetSpacing` (`src/consensus/params.h` line 140): 1,209,600 / 600 = 2,016 for the stock node, 1,209,600 / 150 = 8,064 for the branch. `GetNextWorkRequired` (`src/pow.cpp` lines 14-48 at the node commit, git blob `9a9f4e58178b82a6741b4f5a2a8c0ef02f89d0c7`, `https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/pow.cpp#L14-L48`) keeps the previous `nBits` between retargets, and `ContextualCheckBlockHeader` rejects any header whose `nBits` differs from it (`src/validation.cpp` lines 4155-4157, `bad-diffbits`).

Worked through on the live chain (evidence/chain-data.txt):

| Height | Stock node (interval 2016) | Branch, 150 s (interval 8064) | Agree? |
|---:|---|---|---|
| 2016 | retarget over blocks 0-2015. Block 0 is the shared signet genesis of 2020, so the time span is clamped to 4 × two weeks and the target stays at the limit, `0x1e0377ae` | no retarget, `0x1e0377ae` | yes |
| 4032 | retarget over blocks 2016-4031: about 2,015 × 150 s = 302,250 s, below the clamp of 302,400 s, so target ÷ 4 = `0x1e00ddeb` | no retarget, `0x1e0377ae` | **no: `bad-diffbits`** |

The stock node would accept 4032 only if blocks 2016-4031 averaged more than about 600 s (the harness shows a match at 601 s and a mismatch at 599 s). On a custom signet `nMinimumChainWork` is zero (`src/kernel/chainparams.cpp` line 495), so a syncing stock node does not need the headers pre-sync (the harness prints `PermittedDifficultyTransition` only for reference). The rejection comes from `ContextualCheckBlockHeader` (`bad-diffbits`), which every header must pass.

## Reproduction

`evidence/retarget_harness.cpp` (my own code) builds against the pinned node's build tree and links its `libbitcoin_common.a`, so it runs the branch's real `GetNextWorkRequired`, `PermittedDifficultyTransition` and `CChainParams::SigNet`. It builds 8,070 headers whose nBits are what the branch with 150 s demands, using the real timestamps of blocks 0, 1, 2015 and 2016 and a chosen spacing after that, then asks what the same code with spacing 600 (Bitcoin Core 32.1's value) demands.

```
clang++ -std=c++20 -O1 -arch arm64 -isysroot <MacOSX.sdk> -I node-r1/src/src -I node-r1/build/src \
  -I node-r1/src/src/univalue/include retarget_harness.cpp -o harness \
  build/lib/libbitcoin_common.a build/lib/libbitcoin_util.a build/lib/libbitcoin_clientversion.a \
  build/lib/libbitcoin_consensus.a build/lib/libbitcoin_crypto.a build/src/secp256k1/lib/libsecp256k1.a \
  build/src/univalue/libunivalue.a
./harness 150
```

The harness stops checking at the first mismatch, because a stock node would stop there. Output (full run in evidence/harness-output.txt):

```
interval stock=2016 fast=8064
h=2016 chain_nBits=0x1e0377ae stock_requires=0x1e0377ae MATCH stock_PermittedDifficultyTransition=1
h=4032 chain_nBits=0x1e0377ae stock_requires=0x1e00ddeb MISMATCH(bad-diffbits) stock_PermittedDifficultyTransition=1
first height where stock v32.1 params reject the fast chain's nBits: 4032 (sim spacing after 2016: 150 s)
```

## What I did not check

- I did not run a stock Bitcoin Core binary (the brief forbids running prebuilt upstream binaries). The stock behaviour is shown by the identical `pow.cpp` and the one-line parameter difference, run through the branch's own code with spacing 600.
- Height 4032 has not been mined yet, so the rejection is predicted, not observed.
- The live network also runs HashCover rules from height 1850, which are not in the pinned commit; I did not check them.
- Only SHRINCSNET-style signets that set `signetblocktime` are affected. With the default 600 s the guide's statement holds for the block time.
