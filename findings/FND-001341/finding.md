---
id: "FND-001341"
type: "finding"
title: "The P2MR finalizers pick a 0xc4 ECC leaf whenever one is signed, even after the Tripwire, and bdk-dev then drops the PQC signature"
summary: "rust-miniscript-dev's Mr::get_satisfaction and P2MR PSBT finalizer keep the smallest witness with no leaf-version or Tripwire check, so a PSBT signed for both a 0xc4 and a 0xc2 leaf finalizes through 0xc4, invalid once the Tripwire trips. bdk-dev's finalize_psbt then deletes the SHRINCS signature."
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
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "1052-1070"
    symbol: "Mr::get_satisfaction"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L1052-L1070"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "369-407"
    symbol: "construct_mr_witness"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L369-L407"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "496-545"
    symbol: "finalize, finalize_mall, finalize_input_helper"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L496-L545"
  - pin: "PIN-R1-net-wallet"
    path: "src/wallet/mod.rs"
    blob: "4c8fa002cf9702d5083f42ec304a3e9823705ce6"
    lines: "1727-1762"
    symbol: "Wallet::try_finalize_psbt_with"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/mod.rs#L1727-L1762"
  - pin: "PIN-R1-net-wallet"
    path: "src/p2mr/mod.rs"
    blob: "12f145413f5d8f2e7dcca5eb236260eee36381f1"
    lines: "42-57"
    symbol: "module docs, Signing"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/p2mr/mod.rs#L42-L57"
  - pin: "PIN-R1-net-wallet"
    path: "src/p2mr/mod.rs"
    blob: "12f145413f5d8f2e7dcca5eb236260eee36381f1"
    lines: "198-234"
    symbol: "input_leaves, has_leaves, is_finalized"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/p2mr/mod.rs#L198-L234"
  - pin: "PIN-R1-net-wallet"
    path: "src/p2mr/mod.rs"
    blob: "12f145413f5d8f2e7dcca5eb236260eee36381f1"
    lines: "693-699"
    symbol: "verify_p2mr_input docs"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/p2mr/mod.rs#L693-L699"
  - pin: "PIN-R1-net-wallet"
    path: "src/shrincs/signer.rs"
    blob: "bd2512d36c65a6126dd69a249624a0747fc38671"
    lines: "242-269"
    symbol: "ShrincsSigner::sign_message"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/shrincs/signer.rs#L242-L269"
  - pin: "PIN-R1-net-wallet"
    path: "src/wallet/tx_builder.rs"
    blob: "6a1ab40796e481416528f9042deca892b236aa26"
    lines: "753-779"
    symbol: "TxBuilder::p2mr_ecc_spend"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/tx_builder.rs#L753-L779"
  - pin: "PIN-R1-net-wallet"
    path: "tests/p2mr.rs"
    blob: "20a45da687b8c78f278cbf6606bbb69c8d7f517b"
    lines: "142-200"
    symbol: "spend_through_the_ecc_leaf"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/tests/p2mr.rs#L142-L200"
  - pin: "PIN-R1-net-node"
    path: "doc/p2mr-pqc.md"
    blob: "3b020bd70810c933a4b8315e2915e1bd0ffa10ea"
    lines: "196-210"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/doc/p2mr-pqc.md#L196-L210"
  - pin: "PIN-R1-net-node"
    path: "doc/p2mr-pqc.md"
    blob: "3b020bd70810c933a4b8315e2915e1bd0ffa10ea"
    lines: "109-111"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/doc/p2mr-pqc.md#L109-L111"
  - pin: "PIN-R1-net-node"
    path: "src/script/interpreter.cpp"
    blob: "2f3989308d270872db9e1c869b9084d232eb8925"
    lines: "2285-2291"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/script/interpreter.cpp#L2285-L2291"
  - pin: "PIN-R1-net-node"
    path: "src/test/p2mr_tests.cpp"
    blob: "ca0e2ed550a0428f227bc8214aacd1a8085b41d5"
    lines: "84-91"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/test/p2mr_tests.cpp#L84-L91"
links:
  - type: "about"
    target: "COD-net-miniscript-mr-leaf"
  - type: "about"
    target: "COD-net-miniscript-psbt-mr-witness"
  - type: "about"
    target: "CON-p2mr-tripwire"
  - type: "about"
    target: "FND-000271"
finding_type: "impl-bug"
claim: "Under the condition that a PSBT input spending a P2MR output carries complete signatures for both a 0xc4 (ECC) leaf and a 0xc2 (PQC) leaf, rust-miniscript-dev at 5365f5e finalizes it through the 0xc4 leaf in every key combination at equal tree depth: Mr::get_satisfaction (mr.rs L1052-1070) and the PSBT finalizer's construct_mr_witness (finalizer.rs L369-407) keep the smallest witness_size and never look at the leaf version or any Tripwire state, and neither finalize nor finalize_mall has an option to exclude a leaf version. bdk-dev's Wallet::finalize_psbt goes through the same code and then deletes every P2MR and SHRINCS proprietary field (wallet/mod.rs L1741-1745), including the leaf scripts and the unused SHRINCS signature. Once the Tripwire has tripped, the node rejects that witness in the mempool and in blocks (doc/p2mr-pqc.md L196-210; interpreter.cpp L2287), contrary to Mr::get_satisfaction's documented contract of returning a witness 'which spends the output'."
targets: ["COD-net-miniscript-mr-leaf", "COD-net-miniscript-psbt-mr-witness", "CON-p2mr-tripwire"]
claimed_severity: "low"
severity_argument: "Low row of policy/severity.yaml: 'A deviation with no plausible path to a broken property; defence-in-depth suggestions; edge-case non-interoperability with no security effect.' The output stays spendable through its 0xc2 leaf and no key or signature is exposed; the node simply refuses the transaction. The cost is a failed broadcast, a PSBT that bdk-dev has stripped of its leaves and so cannot be re-signed or re-finalized (sign_p521 and sign_pqc skip finalized inputs and inputs without leaf records, p2mr/mod.rs L326 and L414), and one stateful SHRINCS counter spent on a signature that was thrown away. Not informational: it is code behaviour, not wording, and it contradicts the documented return contract after the Tripwire. Not medium: the caller can avoid it by not adding ECC signatures, by removing them before finalizing, or by wrapping the Satisfier, and no property is lost."
assumptions:
  - "The Tripwire has tripped on the chain the transaction is broadcast to (on SHRINCSNET or regtest this needs the NUMS key broken or -testp2mrtripwirekey, doc/p2mr-pqc.md L184-248)."
  - "The input is a tree with both an ECC leaf and a PQC leaf the signers hold keys for, as in bdk-dev's pqc_and_ecc_descriptor and the other helper descriptors, and someone adds a 0xc4 signature: a cosigner, an automated signer, or a wallet that calls both sign_p521 and sign_pqc."
  - "With the 0xc2 leaf at depth 1, the 0xc4 leaf is not at depth 11 or deeper (10 or more levels deeper; the exact threshold is 11 to 23 depending on the key types). With a stateless SHRINCS signature the 0xc4 leaf wins at every allowed depth (evidence/leaf_choice_output.txt)."
evidence: "Mostly reading; one script of my own and one node unit-test run; no network used. (1) Selection: rust-miniscript-dev 5365f5e, src/descriptor/mr.rs L1052-1070: get_satisfaction maps every leaf of Mr::leaves() through MrLeaf::satisfy, appends script and control block, and takes min_by_key(witness_size); no reference to MrLeafVersion or the Tripwire in the function (grep for 'tripwire' in mr.rs and finalizer.rs at the pin returns nothing). src/psbt/finalizer.rs L369-407: construct_mr_witness walks the input's P2MR leaf-script proprietary records, satisfies each, and keeps the strictly smaller witness_size; L538-541 call it for every P2MR input; finalize and finalize_mall (L496-510) take no leaf filter. src/util.rs L41-48 (blob d73446db6145935a5c7a24d62a581136cecaf27c) define witness_size as the sum of the item lengths (ItemSize for Vec<u8> is len(), with no per-item length prefix) plus the varint of the item count. (2) Sizes: my script evidence/leaf_choice.py reimplements only the size rule with sizes from doc/p2mr-pqc.md (P-521 132 B, secp256k1 64 B, SHRINCS 548-4619 B stateful, 5777 B stateless, L109-111; ECC signatures with SIGHASH_DEFAULT and no sighash byte, as in bdk-dev tests/p2mr.rs L178). Run with python3 -I: at depth 1 the 0xc4 witness_size is 234 B (p521) or 331 B (p521+secp256k1) against 634-6158 B for 0xc2 shrincs/hybrid leaves, so 0xc4 wins in all 18 cases; a depth-1 0xc2 leaf wins only if the 0xc4 leaf sits at depth 11 to 23 or deeper with the smallest stateful signature, and never with a stateless one (MR_MAX_DEPTH 128). (3) bdk-dev 88a2202: tests/p2mr.rs L193-199 signs one PSBT with sign_pqc and sign_p521, finalizes, and asserts the result is MrLeafVersion::Ecc ('the smaller witness wins'). Wallet::try_finalize_psbt_with calls desc.satisfy with PsbtInputSatisfier (wallet/mod.rs L1730-1731), then retains no PSBT_P2MR_PREFIX or PSBT_SHRINCS_PREFIX field (L1741-1745); the comment there says the SHRINCS signatures are now in the witness, which is false when the 0xc4 leaf was chosen. ShrincsSigner::sign_message reserves a stateful counter from its store before signing (shrincs/signer.rs L242-269). TxBuilder::p2mr_ecc_spend (tx_builder.rs L753-779) only changes the fee estimate; there is no matching PQC-only finalization switch. verify_p2mr_input's docs say an ECC spend it accepts is invalid after the Tripwire (p2mr/mod.rs L697-698), so the verify helper does not catch it either. (4) Node: interpreter.cpp L2285-2288 return SCRIPT_ERR_P2MR_ECC_DISABLED for a 0xc4 control byte when the flag is set; validation adds the flag for the mempool and later blocks after tripping. build/bin/test_bitcoin --run_test=p2mr_tests on the node build at d8b7845 passed ('*** No errors detected'), including script_vectors, which checks every ECC vector fails with SCRIPT_ERR_P2MR_ECC_DISABLED under that flag (p2mr_tests.cpp L84-91)."
finder_confidence: 0.85
prior_art: "Searched findings, graveyard, coverage notes and graph for get_satisfaction, construct_mr_witness, 'smallest witness', 'smaller witness' and Tripwire. FND-000271 covers mr() trees with no PQC leaf (frozen after the Tripwire), a different defect: here a PQC leaf exists and is signed but is not chosen. GRV-000178 and GRV-000294 note that get_satisfaction picks the smallest witness, in the context of repeated leaves, and do not consider leaf versions or the Tripwire. COD-net-miniscript-psbt-mr-witness describes the smallest-witness rule without the Tripwire interaction. No CON-prior-art node covers wallet finalizers."
task: "TASK-003442"
lease: "LSE-002199"
follow_ups:
  - title: "Should P2MR signers stop producing 0xc4 signatures, or wallets stop offering 0xc4 leaves, once the Tripwire trips?"
    question: "bdk-dev's sign_p521 and TxBuilder::p2mr_ecc_spend and rust-miniscript-dev's planning and weight helpers have no notion of the Tripwire. After it trips, what in the wallet stack learns that the ECC leaf version is disabled (getp2mrtripwireinfo, a policy flag, a user setting), and which layer is then responsible for refusing to sign, estimate or finalize through 0xc4, so that fee estimates, coin selection and signing all agree with the node?"
    why: "If only the finalizer is fixed, wallets still underestimate fees with p2mr_ecc_spend and still burn ECC signing work, and if only signers are fixed, PSBTs from other tools can still carry 0xc4 signatures. A post-Tripwire wallet that disagrees with the node about which leaves exist fails every spend until a human intervenes, at the moment ECC has just been broken."
    targets: [COD-net-miniscript-mr-leaf, COD-net-miniscript-psbt-mr-witness, CON-p2mr-tripwire]
    severity_guess: "low"
    suggested_kind: "lead-research"
---

# The P2MR finalizers pick a 0xc4 ECC leaf whenever one is signed, even after the Tripwire, and bdk-dev then drops the PQC signature

## Claim

If a PSBT input spending a P2MR output has complete signatures for both a 0xc4 (ECC) leaf and a
0xc2 (PQC) leaf, rust-miniscript-dev at `5365f5e` finalizes it through the 0xc4 leaf. It does
this for every key combination when the two leaves are at the same depth.

- `Mr::get_satisfaction` (`src/descriptor/mr.rs` L1052-1070) satisfies every leaf and keeps
  the one with the smallest `witness_size`.
- The PSBT finalizer's `construct_mr_witness` (`src/psbt/finalizer.rs` L369-407) does the same
  over the input's leaf-script proprietary records. `finalize` and `finalize_mall` (L496-510)
  have no way to exclude a leaf version.
- Neither function reads the leaf version or anything about the Tripwire.

bdk-dev's `Wallet::finalize_psbt` uses the same path. It then removes every P2MR and SHRINCS
proprietary field from the input (`src/wallet/mod.rs` L1741-1745), including the leaf scripts
and the SHRINCS signature that was not used.

After the Tripwire trips, the node rejects any spend through the 0xc4 leaf version, both in the
mempool and in blocks (`doc/p2mr-pqc.md` L196-210; `src/script/interpreter.cpp` L2287).
`get_satisfaction` is documented to return the smallest witness "which spends the output", but
after the Tripwire the witness it returns does not.

## Answer to the task's question

Mostly yes. With both sets of signatures present, both finalizers choose 0xc4, and neither has a
PQC-only switch. Three corrections to the question as asked:

- The SHRINCS sizes in the question are wrong. At the node pin, a SHRINCS signature is 548 to
  4,619 bytes when stateful and 5,777 bytes when stateless (`doc/p2mr-pqc.md` L109-111). It is
  not 324 or 3,668 bytes. The conclusion does not change.
- "Always" holds at equal depth, but not at every depth. Control blocks grow by 32 bytes per
  level, so a 0xc2 leaf at depth 1 wins with the smallest stateful signature if the 0xc4 leaf is
  at depth 11 to 23 or deeper, depending on the key types. With a stateless signature the 0xc4
  leaf wins at every depth up to the maximum of 128 (`evidence/leaf_choice_output.txt`).
- "No way to force PQC-only" is too strong. A caller can leave the 0xc4 signatures out of the
  PSBT, remove them before finalizing, or pass `Descriptor::satisfy` a `Satisfier` that returns
  `None` from `lookup_mr_sig` for ECC keys. What is missing is any built-in option, and any
  guard.

## Worked sizes

My script (`evidence/leaf_choice.py`) reimplements only the size rule, using the node's
signature sizes. The rule is the library's `witness_size` (`src/util.rs` L41-48): the sum of the
item lengths plus the varint of the item count, with no length prefix per item. ECC signatures
are counted at 132 bytes, without a sighash byte, as bdk-dev's test shows with `SIGHASH_DEFAULT`
(`tests/p2mr.rs` L178). The script gives these sizes at depth 1:

| PQC leaf | stateful min | stateless | ECC leaf `p521(P)` | ECC leaf `p521(P,X)` |
|:--|--:|--:|--:|--:|
| `shrincs` | 634 B | 5,863 B | 234 B | 331 B |
| `hybrid(S,P)` | 833 B | 6,062 B | 234 B | 331 B |
| `hybrid(S,P,X)` | 929 B | 6,158 B | 234 B | 331 B |

bdk-dev's own test confirms the leaf choice. At `tests/p2mr.rs` L193-199 it signs one PSBT
with both `sign_pqc` and `sign_p521`, finalizes it, and asserts that the spend went through
`MrLeafVersion::Ecc`.

## What happens to a user after the Tripwire

This is a code walk, not a regtest run.

1. The wallet signs with `sign_pqc`. With a state store, `ShrincsSigner::sign_message`
   reserves a stateful counter (`src/shrincs/signer.rs` L242-269).
2. A cosigner, or the same wallet, also runs `sign_p521`.
3. `finalize_psbt` returns `true` with a 0xc4 witness and deletes the leaf records and the
   SHRINCS signature. The comment at L1741 says the SHRINCS signatures are now in the witness,
   which is false in this case.
4. The node refuses the transaction with `SCRIPT_ERR_P2MR_ECC_DISABLED`.
   `verify_finalized_psbt_input` does not catch this beforehand: its docs say the Tripwire is a
   property of the chain (`src/p2mr/mod.rs` L697-698).
5. The finalized PSBT cannot be fixed in place. `sign_pqc` and `sign_p521` skip inputs that are
   finalized or that have no leaf records (L326 and L414), so the user must build and sign a new
   PSBT. That spends a second stateful counter.

The coins stay safe and spendable through the 0xc2 leaf. Elsewhere bdk-dev takes care not to
spend signer state on a leaf that cannot be used (comment at `src/p2mr/mod.rs` L199-201). This
path spends that state anyway.

## Suggested fix (for the maintainers of the sister forks to judge)

- Add a leaf-version filter to the P2MR finalization path, for example a `finalize` variant or a
  satisfier wrapper that ignores 0xc4.
- In bdk-dev, add a PQC-only finalization switch, or make `finalize_psbt` refuse to throw away a
  SHRINCS signature when it chooses a 0xc4 leaf.
- Change the `get_satisfaction` docs to say the choice ignores the Tripwire.

## What I did not check

- I did not run any rust-miniscript-dev or bdk-dev code (the brief forbids it). The size model
  is my own reimplementation.
- I did not run a regtest node through a real post-Tripwire spend. bdk-dev's ignored
  `p2mr_regtest` test does that for a single-leaf choice, and I did not run it.
- I did not look at signers other than `sign_pqc` and `sign_p521`.
