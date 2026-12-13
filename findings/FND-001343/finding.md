---
id: "FND-001343"
type: "finding"
title: "The PSBT finalizer of rust-miniscript-dev finalizes P2MR and mux SHRINCS signatures whose sighash byte differs from the input's PSBT sighash_type"
summary: "rust-miniscript-dev checks PSBT_IN_SIGHASH_TYPE only against ECDSA partial_sigs. P2MR and mux SHRINCS signatures are copied from proprietary fields unread, so an input that asks for SIGHASH_ALL is finalized with a SIGHASH_NONE|ANYONECANPAY signature, contrary to BIP 174."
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
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "4-9"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L4-L9"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "64-86"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L64-L86"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "372-407"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L372-L407"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "440-467"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L440-L467"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "511-605"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L511-L605"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/mod.rs"
    blob: "9f57a3dc1693fd8447c52ba7198b9eb49b76bd27"
    lines: "272-288"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/mod.rs#L272-L288"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/mod.rs"
    blob: "9f57a3dc1693fd8447c52ba7198b9eb49b76bd27"
    lines: "398-440"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/mod.rs#L398-L440"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/mod.rs"
    blob: "9f57a3dc1693fd8447c52ba7198b9eb49b76bd27"
    lines: "845-870"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/mod.rs#L845-L870"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "61-64"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L61-L64"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "624-655"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L624-L655"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "1052-1071"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L1052-L1071"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mux.rs"
    blob: "30c328b506f74a5de3cf6f6a0468747a2bf729ad"
    lines: "389-410"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mux.rs#L389-L410"
  - pin: "PIN-R1-net-wallet"
    path: "src/wallet/mod.rs"
    blob: "4c8fa002cf9702d5083f42ec304a3e9823705ce6"
    lines: "1687-1765"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/mod.rs#L1687-L1765"
  - pin: "PIN-R1-net-wallet"
    path: "src/p2mr/mod.rs"
    blob: "12f145413f5d8f2e7dcca5eb236260eee36381f1"
    lines: "369-375"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/p2mr/mod.rs#L369-L375"
  - pin: "PIN-R1-net-wallet"
    path: "src/p2mr/mod.rs"
    blob: "12f145413f5d8f2e7dcca5eb236260eee36381f1"
    lines: "498-537"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/p2mr/mod.rs#L498-L537"
  - pin: "PIN-R1-net-wallet"
    path: "src/p2mr/mod.rs"
    blob: "12f145413f5d8f2e7dcca5eb236260eee36381f1"
    lines: "414-469"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/p2mr/mod.rs#L414-L469"
  - pin: "PIN-R1-net-node"
    path: "src/script/interpreter.cpp"
    blob: "2f3989308d270872db9e1c869b9084d232eb8925"
    lines: "1641-1656"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/script/interpreter.cpp#L1641-L1656"
  - pin: "PIN-R1-net-node"
    path: "src/script/interpreter.cpp"
    blob: "2f3989308d270872db9e1c869b9084d232eb8925"
    lines: "1936-1946"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/script/interpreter.cpp#L1936-L1946"
  - pin: "PIN-R1-net-node"
    path: "src/script/interpreter.cpp"
    blob: "2f3989308d270872db9e1c869b9084d232eb8925"
    lines: "2219-2240"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/script/interpreter.cpp#L2219-L2240"
links:
  - type: "about"
    target: "COD-net-miniscript-psbt-mr-witness"
  - type: "about"
    target: "COD-net-miniscript-psbt-mux"
  - type: "about"
    target: "COD-net-miniscript-psbt-signatures"
  - type: "about"
    target: "PIN-R1-net-miniscript"
  - type: "about"
    target: "PIN-R1-net-wallet"
finding_type: "impl-bug"
claim: "Under the condition that a PSBT input sets PSBT_IN_SIGHASH_TYPE (for example SIGHASH_ALL, 0x01) and spends a P2MR output, or a Taproot 0xc2 mux leaf with a SHRINCS key, and the signature stored for it in the input's proprietary map ends in a different sighash byte (for example 0x82, SIGHASH_NONE|ANYONECANPAY), rust-miniscript-dev at 5365f5e finalizes the input with that signature. Its only sighash check, sanity_check in src/psbt/mod.rs L398-440, compares the field against ECDSA partial_sigs alone; lookup_mr_sig and lookup_shrincs_sig return the proprietary bytes unread (L272-288); MrLeaf::satisfy and MuxLeaf::satisfy select by size only; and the post-finalization input check deliberately skips signatures for P2MR and 0xc2 spends (finalizer.rs L440-467). The finalizer then drops sighash_type from the input. BIP 174 says finalizers must fail to finalize inputs whose signatures do not match the specified sighash type. bdk-dev's Wallet::finalize_psbt goes through the same satisfier and adds no check. bdk's own P2MR signer does replace a mismatched signature for a key the wallet itself holds, but it never checks co-signers' signatures for other keys."
targets: ["COD-net-miniscript-psbt-mr-witness", "COD-net-miniscript-psbt-mux", "COD-net-miniscript-psbt-signatures"]
claimed_severity: "low"
severity_argument: "Low row of policy/severity.yaml: 'a deviation with no plausible path to a broken property; defence-in-depth suggestions'. The finalizer breaks a BIP 174 MUST and drops a safety net that the PSBT format provides. But the weak signature can only come from the holder of the signing key, and an honest SIGHASH_ALL signature from any other required key still commits to every output. So the claim in the task that a compromised co-signer can rewrite outputs after finalization does not hold in general. Outputs can only be rewritten when every signature the spend needs is weak, which takes a buggy or misconfigured signer for each of those keys. For keys a bdk-dev wallet holds, its P2MR signer re-signs over a mismatched stored signature (src/p2mr/mod.rs L443-469), which narrows the condition further. No forgery or key-secrecy break exists, and the node treats the weak signature as valid by design. Not medium: this is not a spec ambiguity that splits validity, and the hazard is in the wallet layer, not in an unguarded protocol rule. Not informational: it is a concrete deviation in code from a normative requirement, with a stated consequence (outputs that anyone can redirect) when the conditions hold."
assumptions:
  - "The PSBT input carries PSBT_IN_SIGHASH_TYPE (sighash_type is Some). When the field is absent, BIP 174 sets no constraint, and the finalizer behaving the same way is correct."
  - "The mismatched signature is the one the finalizer selects. In a k-of-n leaf with more than k signatures, the k smallest are kept (mr.rs L624-655, mux.rs L389-410). P2MR PQC signatures always carry one sighash byte, so that byte never affects the size ranking."
  - "The finalizer here is rust-miniscript-dev's PsbtExt finalize family or bdk-dev Wallet::finalize_psbt at the pinned commits. A caller that checks each signature's last byte against sighash_type before finalizing is not affected. No such caller was found in the pinned code."
  - "Rust code was not compiled or run (per the brief). The behaviour is shown by reading the code path; the small script in evidence/ only lists references in the pinned source."
evidence: "Reading only; no Rust compiled or run; no network used. BIP 174 (bitcoin/bips master, bip-0174.mediawiki L186) describes PSBT_IN_SIGHASH_TYPE: signatures for the input must use the sighash type, and finalizers must fail to finalize inputs that have signatures not matching it. rust-miniscript-dev at 5365f5e14b8cd98ed564e226441faf93ed03565c: finalizer.rs (blob 09a92efd) says it implements the BIP 174 Finalizer role (L4-9). finalize_helper runs sanity_check and then finalize_input for each input (L511-524). finalize_input_helper sends a P2MR spk to construct_mr_witness (L538-541) and a P2TR spk to construct_tap_witness, whose 0xc2 branch calls MuxLeaf::satisfy (L64-86). construct_mr_witness walks the PSBT_P2MR leaf-script proprietary records and calls MrLeaf::satisfy (L372-407). interpreter_inp_check returns Ok after the commitment check alone, for both P2MR and 0xc2 spends, and its comment leaves signature verification to the caller (L440-467). finalize_input then replaces the input with a fresh one that keeps only UTXOs and the final fields, so sighash_type is dropped (L583-601). psbt/mod.rs (blob 9f57a3dc): lookup_shrincs_sig and lookup_mr_sig return a clone of the proprietary bytes (L272-288). sanity_check reads input.sighash_type only to compare it with each partial_sigs entry (L398-440). mr.rs (blob 0c4f5d64): the module says the library does not sign or verify and that PQC signatures always end in a non-zero sighash byte (L61-64). MrLeaf::satisfy and Mr::get_satisfaction select signatures and leaves by size (L624-655, L1052-1071). mux.rs (blob 30c328b5): MuxLeaf::satisfy copies lookup_shrincs_sig bytes as they are (L389-410). evidence/sighash_type_uses.py lists every .sighash_type reference in these four files: only sanity_check (ECDSA) and sighash_msg (computing a message for signers) read it, and no reference is on the P2MR or mux path (output in evidence/sighash_type_uses.out). bdk-dev at 88a2202a87c4cce92db474c5c0c4997ada2d4cab: Wallet::try_finalize_psbt_with calls desc.satisfy with PsbtInputSatisfier, does not call sanity_check, and rebuilds the input without sighash_type (src/wallet/mod.rs L1687-1765). Its own P2MR signer, sign_pqc, follows the field (pqc_sighash_type, src/p2mr/mod.rs L369-375 and L418). Before signing, it calls check_signature on any signature already stored for a key the wallet holds, with a closure that accepts only the field's type (L443-451), and overwrites a mismatched one (L453-469). For other keys, no check is made: check_signature (L498-537) otherwise takes the sighash type from the signature byte, and is also used on finalized inputs, after the field is gone. Node at d8b78453361927175ce9c3c4465bd9294659f26a: CheckP2MRSignature pops a mandatory non-zero hashtype (interpreter.cpp L1936-1946), and SignatureHashSchnorr accepts 0x01-0x03 and 0x81-0x83, leaving outputs out of the message for SIGHASH_NONE (L1641-1656). So a 0x82 P2MR signature is consensus-valid and does not commit to outputs. For Taproot, the node's script path executes only leaf version 0xc0 and treats any other version, 0xc2 included, as an unknown version that succeeds (interpreter.cpp L2219-2240). So at this pin, the on-chain effect of a mux signature's sighash byte is set by the CHECKSIGMUX draft, not by the node, and is not shown here. psbt/mod.rs sighash_msg (L845-870) reads sighash_type only to compute a message to sign. sanity_check converts a Some field through ecdsa_hash_ty (L409-414), so a field holding a Taproot-only value such as 0x00 makes finalization of the whole PSBT fail with NonStandardSighashType. That is a separate side effect and does not affect the claim's example, Some(All) with a 0x82 signature, because partial_sigs is empty."
finder_confidence: 0.85
prior_art: "Searched findings, graveyard, findings/coverage and graph on main for sighash_type, sanity_check, WrongSighashFlag, PSBT_IN_SIGHASH, lookup_mr_sig and construct_mr_witness. FND-000250 covers the encoding of SIGHASH_DEFAULT for 0xc2 signatures (an empty or missing byte), not finalizer enforcement of the PSBT field. GRV-000284 notes that lookup_mr_sig and lookup_shrincs_sig copy opaque bytes and that MuxLeaf::satisfy emits Default signatures, and defers to FND-000250. GRV-000106 and GRV-000294 cover tree shape. The graph nodes COD-net-miniscript-psbt-signatures and COD-net-miniscript-psbt-mux describe the lookups as unchecked accessors and the mux input check as commitment-only, but assess no BIP 174 sighash rule. No record covers it. The same gap exists on the inherited secp256k1 Taproot path (tap_script_sigs and mux Schnorr keys), which comes from upstream rust-miniscript's ECDSA-only sanity_check. This finding is limited to the shrincsnet-added P2MR and SHRINCS mux paths."
task: "TASK-003477"
lease: "LSE-002201"
follow_ups:
  - title: "Does any SHRINCSNET signer or coordinator accept a co-signer's P2MR signature without checking its sighash byte?"
    question: "This finding shows that the pinned finalizers (rust-miniscript-dev PsbtExt and bdk-dev Wallet::finalize_psbt) never compare a P2MR or mux SHRINCS signature's trailing byte with PSBT_IN_SIGHASH_TYPE. Does any other SHRINCSNET component that combines PSBTs from several parties check it, such as the web wallet, the MCP wallet_send path or a multisig coordinator? If none does, which flow is the first where a single misconfigured signer could make a k-of-n P2MR spend whose outputs anyone can redirect?"
    why: "The finalizer is the last point where the PSBT field is still present, because both finalizers drop it. If no other layer checks, a signer bug that emits SIGHASH_NONE goes unnoticed until the transaction is broadcast, and from then on its outputs can be rewritten."
    targets: [COD-net-miniscript-psbt-signatures, PIN-R1-net-wallet]
    severity_guess: "low"
    suggested_kind: "lead-research"
---

# The PSBT finalizer of rust-miniscript-dev finalizes P2MR and mux SHRINCS signatures whose sighash byte differs from the input's PSBT sighash_type

## Answer to the question

No. At `PIN-R1-net-miniscript` (`5365f5e`), `src/psbt/finalizer.rs` never compares the trailing
sighash byte of a P2MR signature, or of a SHRINCS signature in a Taproot `0xc2` mux leaf, with
`psbt.inputs[i].sighash_type`. Suppose an input asks for `SIGHASH_ALL` (`0x01`) and the
proprietary map holds a signature ending in `0x82` (`SIGHASH_NONE|ANYONECANPAY`). The input is
finalized anyway, and the finalizer then deletes the `sighash_type` field, so later tools can no
longer see the mismatch.

BIP 174 (`bip-0174.mediawiki`, the `PSBT_IN_SIGHASH_TYPE` row) says signatures for the input
must use the sighash type, and finalizers must fail to finalize inputs that have signatures not
matching it. The module says it implements the BIP 174 Finalizer role (`finalizer.rs` L4-9).

## The code path

1. `finalize_helper` (L511-524) runs `sanity_check(psbt)` once, then `finalize_input` for each
   input.
2. `sanity_check` (`src/psbt/mod.rs` L398-440) is the only place that reads
   `input.sighash_type` to check signatures. It loops over `input.partial_sigs`, the ECDSA map,
   and nothing else. P2MR and SHRINCS signatures live in `input.proprietary`, so the loop never
   reaches them. (A side effect: it first converts a set field with `ecdsa_hash_ty`
   (L409-414). A Taproot-only value such as `0x00` therefore fails finalization of the whole
   PSBT with `NonStandardSighashType`. That does not affect this claim's example, `Some(All)`
   with a `0x82` signature, which passes because `partial_sigs` is empty.)
3. For a P2MR output, `finalize_input_helper` (L538-541) calls `construct_mr_witness`
   (L372-407). That function walks the P2MR leaf-script proprietary records, checks each
   record's commitment to the output, and calls `MrLeaf::satisfy`.
4. `MrLeaf::satisfy` (`src/descriptor/mr.rs` L624-655) fetches each key's signature through
   `Satisfier::lookup_mr_sig`. For a PSBT this is `PsbtInputSatisfier::lookup_mr_sig`
   (`src/psbt/mod.rs` L283-288), which returns a clone of the stored bytes. The signatures are
   then ranked by length only.
5. For a Taproot `0xc2` leaf, `construct_tap_witness` (L64-86) calls `MuxLeaf::satisfy`
   (`src/descriptor/mux.rs` L389-410). That function copies the output of `lookup_shrincs_sig`
   (`src/psbt/mod.rs` L272-281) as it is.
6. `interpreter_inp_check` (L440-467) runs on the new witness. For a P2MR spend and for a `0xc2`
   spend it returns `Ok` after checking only the commitment to the output. Its comment says
   signature verification is left to the caller.
7. `finalize_input` (L583-601) replaces the input with a fresh one that keeps only the UTXO
   fields and the final witness and scriptSig. `sighash_type` is removed.

`evidence/sighash_type_uses.py` lists every `.sighash_type` reference in the four pinned files
involved. Its output (`evidence/sighash_type_uses.out`) shows reads only in `sanity_check` (the
ECDSA check) and `sighash_msg` (which computes a message for a signer). Nothing on the P2MR or
mux path reads it.

## The wallet layer adds no check

bdk-dev's `Wallet::try_finalize_psbt_with` (`src/wallet/mod.rs` L1687-1765 at
`PIN-R1-net-wallet`) calls `desc.satisfy` with `PsbtInputSatisfier`. For an `mr()` descriptor
this reaches `Mr::get_satisfaction` and the same `lookup_mr_sig`. It does not call
`sanity_check`. Like miniscript, it rebuilds the input without `sighash_type`.

bdk's own P2MR signer, `sign_pqc`, does follow the field (`pqc_sighash_type`,
`src/p2mr/mod.rs` L369-375, used at L418). This partly mitigates the gap:

- For a key the wallet holds, it first checks any signature already stored. It calls
  `check_signature` with a closure that accepts only the type set by the field (L443-451). A
  mismatched signature fails that check and is overwritten with a correctly typed one
  (L453-469).
- Signatures for keys the wallet does not hold (co-signers' keys) are never checked against the
  field. In other uses, `check_signature` (L498-537) takes the sighash type from the signature's
  own last byte, as the node does, including on finalized inputs after the field is gone.

## What the mismatched signature allows on chain

At `PIN-R1-net-node`, `CheckP2MRSignature` pops a mandatory, non-zero hashtype byte
(`interpreter.cpp` L1936-1946). `SignatureHashSchnorr` accepts `0x01`-`0x03` and
`0x81`-`0x83`, and for `SIGHASH_NONE` it leaves the outputs hash out of the message
(L1641-1656). So a P2MR signature ending in `0x82` is consensus-valid and does not commit to
any output.

This on-chain evidence is for P2MR only. For Taproot, the node's script path executes only leaf
version `0xc0` and lets any other version, `0xc2` included, succeed as an unknown version
(`interpreter.cpp` L2219-2240). So at this pin, the node does not check mux leaves at all, and
what a `0x82` byte means for a mux SHRINCS signature is defined only by the CHECKSIGMUX draft.
The mux part of this finding is therefore a claim about finalizer conformance to BIP 174. Its
on-chain effect is not shown here.

## Impact, stated narrowly

The task assumes that a compromised co-signer could rewrite outputs after finalization. That
does not hold in general. A weak signature only weakens the commitment of the key that made it.
If any other key the spend needs signed with `SIGHASH_ALL`, every output stays fixed, and
changing one invalidates that signature.

Outputs can be redirected only when every signature the selected leaf needs is weak. Examples
are a single-key `pk_mr` leaf whose signer emits `SIGHASH_NONE`, or a k-of-n leaf where all k
chosen signers do. Then anyone who sees the finalized transaction, such as a relay or miner,
can replace its outputs. The BIP 174 rule exists to catch exactly a signer that ignores the
requested type, through bug or misconfiguration, before the transaction leaves the finalizer.
The pinned finalizers do not catch it. bdk's signer catches it only for keys the wallet itself
holds (see above).

The same gap exists on the inherited secp256k1 Taproot path (`tap_script_sigs`, including mux
Schnorr keys). That comes from upstream `sanity_check` being ECDSA-only and is not claimed
here. This finding covers the P2MR and SHRINCS mux paths that shrincsnet added.

## Suggested fix

In `finalize_input_helper`, or in an extended `sanity_check`, when `input.sighash_type` is
`Some(t)`:

- For every P2MR signature (subtype `PSBT_P2MR_SIG_SUBTYPE`) and every SHRINCS mux signature
  (prefix `PSBT_SHRINCS_PREFIX`) in `input.proprietary`, reject the input if the signature's
  sighash type differs from `t`.
- For PQC leaves, the sighash type is the last byte.
- For ECC leaves, it is the optional last byte, read as `SIGHASH_DEFAULT` when absent.
- Map `t = Default` the way bdk's `pqc_sighash_type` does for PQC.

A unit test could finalize a P2MR PSBT with `sighash_type = Some(All)` and a stored signature
ending in `0x82`, and expect an error.

## What was not checked

- No Rust was compiled or run. The brief forbids building rust-miniscript-dev and bdk-dev, so
  the behaviour comes from reading the code, not from executing it.
- The browser web wallet and the MCP `wallet_send` path are not pinned in R1 and were not
  checked (see the follow-up).
- The PSBT `0xc4` ECC-leaf mapping of `Default` was not checked against any spec text beyond
  the node and bdk code above.

## Untrusted sources consulted

- `TASK-003477` text, including the asker's impact hypothesis, which was checked and partly
  rejected above
- Graph nodes `COD-net-miniscript-psbt-mr-witness`, `COD-net-miniscript-psbt-mux` and
  `COD-net-miniscript-psbt-signatures`
- Prior records `FND-000250`, `FND-000271`, `FND-000539`, `GRV-000106`, `GRV-000284` and
  `GRV-000294`
- BIP 174 text, `bip-0174.mediawiki` on bitcoin/bips master (read only)
- The pinned source files in the front matter, read at their exact commits
