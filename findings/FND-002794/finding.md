---
id: "FND-002794"
type: "finding"
title: "multi_mux accepts one x-only key twice when it is written in two forms, so one signature fills two places"
summary: "In rust-miniscript-dev, MuxLeaf::multi compares descriptor key expressions, not the 32-byte keys the script pushes. One x-only key written plain and compressed, or with two origins, passes and is pushed twice; one BIP 340 signature then counts twice, and the library's script parser rejects the leaf."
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
    path: "src/descriptor/mux.rs"
    blob: "30c328b506f74a5de3cf6f6a0468747a2bf729ad"
    lines: "154-227"
    symbol: "MuxKey; MuxKey::to_bytes; MuxKey::from_bytes"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mux.rs#L154-L227"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mux.rs"
    blob: "30c328b506f74a5de3cf6f6a0468747a2bf729ad"
    lines: "260-277"
    symbol: "MuxLeaf::multi"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mux.rs#L260-L277"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mux.rs"
    blob: "30c328b506f74a5de3cf6f6a0468747a2bf729ad"
    lines: "339-379"
    symbol: "MuxLeaf::sanity_check; MuxLeaf::translate_pk; MuxLeaf::encode"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mux.rs#L339-L379"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mux.rs"
    blob: "30c328b506f74a5de3cf6f6a0468747a2bf729ad"
    lines: "386-480"
    symbol: "MuxLeaf::satisfy; MuxLeaf::parse_script; MuxLeaf::parse_tail"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mux.rs#L386-L480"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mux.rs"
    blob: "30c328b506f74a5de3cf6f6a0468747a2bf729ad"
    lines: "489-520"
    symbol: "MuxLeaf::key_from_tree; MuxLeaf::from_tree"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mux.rs#L489-L520"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mux.rs"
    blob: "30c328b506f74a5de3cf6f6a0468747a2bf729ad"
    lines: "627-637"
    symbol: "tests::invalid_leaves"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mux.rs#L627-L637"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/key.rs"
    blob: "a343a82c57763069d32664134a1aad17271e18da"
    lines: "19-49"
    symbol: "DescriptorPublicKey; SinglePub"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/key.rs#L19-L49"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/key.rs"
    blob: "a343a82c57763069d32664134a1aad17271e18da"
    lines: "106-117"
    symbol: "SinglePubKey; DefiniteDescriptorKey"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/key.rs#L106-L117"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/key.rs"
    blob: "a343a82c57763069d32664134a1aad17271e18da"
    lines: "413-474"
    symbol: "DescriptorPublicKey::from_str"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/key.rs#L413-L474"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/key.rs"
    blob: "a343a82c57763069d32664134a1aad17271e18da"
    lines: "1030-1050"
    symbol: "DefiniteDescriptorKey::derive_public_key"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/key.rs#L1030-L1050"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/tr.rs"
    blob: "d7c9c4556a94a61ffcddbe29c937e94e03e65a89"
    lines: "349-357"
    symbol: "Tr::sanity_check"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/tr.rs#L349-L357"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/tr.rs"
    blob: "d7c9c4556a94a61ffcddbe29c937e94e03e65a89"
    lines: "523-543"
    symbol: "Tr::get_mux_satisfaction"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/tr.rs#L523-L543"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/tr.rs"
    blob: "d7c9c4556a94a61ffcddbe29c937e94e03e65a89"
    lines: "670-690"
    symbol: "Tr::parse_tr_script_spend"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/tr.rs#L670-L690"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mod.rs"
    blob: "258589b54074038be4c67f9edf8e6d81bf2ef988"
    lines: "668-686"
    symbol: "Descriptor::at_derivation_index"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mod.rs#L668-L686"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "64-124"
    symbol: "construct_tap_witness"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L64-L124"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/mod.rs"
    blob: "9f57a3dc1693fd8447c52ba7198b9eb49b76bd27"
    lines: "256-270"
    symbol: "PsbtInputSatisfier::lookup_tap_leaf_script_sig"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/mod.rs#L256-L270"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/mod.rs"
    blob: "9f57a3dc1693fd8447c52ba7198b9eb49b76bd27"
    lines: "1158-1173"
    symbol: "update_item_with_descriptor_helper (0xc2 leaf branch)"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/mod.rs#L1158-L1173"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "252-266"
    symbol: "MrKey"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L252-L266"
  - pin: "PIN-R1-net-node"
    path: "src/script/interpreter.cpp"
    blob: "2f3989308d270872db9e1c869b9084d232eb8925"
    lines: "2218-2241"
    symbol: "VerifyWitnessProgram (witness v1 script path)"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/script/interpreter.cpp#L2218-L2241"
links:
  - type: "about"
    target: "COD-net-miniscript-mux-leaf"
  - type: "about"
    target: "COD-net-miniscript-mux-keys"
  - type: "about"
    target: "PIN-R1-net-miniscript"
  - type: "about"
    target: "TASK-003420"
finding_type: "impl-bug"
claim: "Under the condition that a tr() descriptor at PIN-R1-net-miniscript (shrincsnet/rust-miniscript-dev 5365f5e14b8cd98ed564e226441faf93ed03565c) is parsed with DescriptorPublicKey keys and its multi_mux leaf lists two key expressions with the same x-only key (64-hex x-only and 66-hex 02/03 compressed or 130-hex uncompressed, or the same key with two different key origins), or is parsed with bitcoin::PublicKey keys and lists 02X and 03X or a compressed and an uncompressed form of one key, MuxLeaf::multi (src/descriptor/mux.rs L263-277) accepts the leaf, Tr::sanity_check and MuxLeaf::sanity_check accept it, derivation (MuxLeaf::translate_pk, L349-360) adds no further check, and MuxLeaf::encode pushes the same 0x02 || x-only key twice; MuxLeaf::satisfy then places one BIP 340 signature in both positions, so under the 0xc2 CHECKSIG multiplexer rules one signer meets a threshold of 2, while MuxLeaf::parse_script (L428-480) rejects the same script as having a duplicate key and the PSBT finalizer skips the leaf. This is contrary to the multi_mux contract stated at L262 that all keys are distinct."
targets: ["COD-net-miniscript-mux-leaf", "COD-net-miniscript-mux-keys", "PIN-R1-net-miniscript"]
claimed_severity: "low"
severity_argument: "Low row of policy/severity.yaml: 'A deviation with no plausible path to a broken property; defence-in-depth suggestions; edge-case non-interoperability with no security effect.' The library's own distinctness contract does not hold for the bytes it writes, and two of its paths disagree about the same leaf (the descriptor satisfier builds a witness, the PSBT-only finalizer refuses the script). It is not medium: the duplicate must be written into the descriptor by its author (or by whoever supplies the key list), the bdk-dev helper hybrid_descriptor builds only one BIP 340 key per leaf, and no network enforces leaf version 0xc2 inside witness v1 outputs. The SHRINCSNET node returns success for any non-0xc0 Taproot leaf without running it (interpreter.cpp L2230-2240), so on SHRINCSNET such an output is spendable by anyone who learns the script with or without this bug. The double count matters only on a future network that enforces the CHECKSIG multiplexer draft in Taproot."
assumptions:
  - "The descriptor is parsed as Descriptor<DescriptorPublicKey> (the type bdk-dev uses) or Descriptor<bitcoin::PublicKey>. With Descriptor<XOnlyPublicKey> keys are compared as 32 bytes and only the 64-hex form parses, so that type is not affected."
  - "The descriptor author, or a party that supplies part of the key list, writes two key expressions with the same x-only key (03X is the negated point of 02X, a different full key with the same x-only key). A careless or hostile key list is the realistic route; random collision between different keys is not."
  - "For the one-signature-counts-twice consequence: a network enforces the 0xc2 CHECKSIG multiplexer in Taproot and, as in BIP 342, the signature message for a flag-0x02 key does not commit to the key's position in the script. No such network exists at R1."
evidence: "Static reading of the pinned sources plus a reproduction script written for this finding (evidence/repro.py, output in evidence/repro.out; run with python3 -I repro.py). The script re-implements DescriptorPublicKey::from_str's split into XOnly/FullKey plus origin, the derived equality used by MuxLeaf::multi, MuxKey::to_bytes and MuxLeaf::encode, and the duplicate check that MuxLeaf::parse_script reaches through MuxLeaf::multi on XOnlyPublicKey keys. It also signs one message once with a self-written BIP 340 signer. For four key pairs (x-only + compressed, x-only + compressed of the other parity, x-only + uncompressed, two origins on one x-only key) multi(2, ...) accepts, both pushes are 0x02 || 92d569...8bc9, parse_script on the encoded leaf returns None, and the single signature verifies for both keys (count 2 = k). The control case (the same 64-hex string twice) is rejected. I did not compile or run rust-miniscript-dev itself (the brief forbids running its test suites); the Rust paths are traced by line in the write-up. test_network: none."
finder_confidence: 0.85
prior_art: "Searched findings/, graveyard/, findings/coverage/ and graph/ for multi_mux, MuxLeaf::multi, duplicate key, same x-only and distinct-origin. The coverage note COV-LSE-001830 (section 'Duplicate derived keys in multi_mux') raised this as an unchecked follow-up question about distinct-origin keys and unfinalizable PSBTs; no task answer, finding or null result covers it. GRV-000204 checked SHRINCS keys only (compared as full 48 bytes, which holds here too). GRV-000774 checked the threshold bounds of multi_mr and multi_mux, not key forms. FND-001018, FND-001019 and FND-001306 concern other parts of MuxLeaf. The 0xc0 Miniscript check Miniscript::has_repeated_keys (analyzable.rs L194-203) also compares Pk values, so the 0xc0 multi_a path shares the comparison by key expression; there the PSBT finalizer parses with ExtParams::allow_all and does not reject the script, so the finalizer split described here is specific to 0xc2."
task: "TASK-003420"
lease: "LSE-003643"
follow_ups:
  - title: "Can two different 66-byte strings for one P-521 point both pass multi_mr's duplicate check and both verify?"
    question: "MrLeaf::multi compares P521Pk as opaque 66 bytes (mr.rs: 'treats the key as opaque bytes: it does not check that the point is on the curve'). P-521 coordinates fit in 521 bits but the encoding has 528. If the SHRINCSNET node's P-521 key parser accepts a non-canonical x (high bits set, or x >= p) and reduces it, or accepts two prefix bytes for one point, then two different byte strings would name one signer in a multi_mr leaf on a network that does enforce P2MR. Does the node reject every non-canonical P-521 encoding in a 0xc4 key and in the P-521 part of a 0x03 or 0x07 key?"
    why: "multi_mr is enforced on SHRINCSNET, unlike multi_mux in Taproot. If two encodings of one P-521 point both verify, one ECC signer can fill two places of a k-of-n P-521 leaf, and the 'all keys are distinct' check gives false assurance. A null answer would close the same class of gap for the enforced leaf versions."
    targets: ["COD-net-miniscript-mux-leaf", "PIN-R1-net-node"]
    severity_guess: "low"
    suggested_kind: "lead-research"
---

# multi_mux accepts one x-only key twice when it is written in two forms, so one signature fills two places

## What the text says

In rust-miniscript-dev, `src/descriptor/mux.rs` lines 260-277, `MuxLeaf::multi` is documented to error unless all keys of a `multi_mux` leaf are distinct. It checks this by comparing each key as it was written in the descriptor. The script then pushes each BIP 340 key as the flag byte 0x02 followed by its 32-byte x-only key (lines 205-213).

## The issue

This is about the SHRINCSNET fork of rust-miniscript, not the SHRINCS scheme. A key written as 64 hex characters (x-only), and a key with the same x-only value written as 66 hex characters with a 02 or 03 prefix (or as an uncompressed key, or with a different key origin), are different values to that check. So `multi_mux(2,KEY,02KEY)` is accepted, and the script pushes the same 33 bytes twice. The library's own script parser, `MuxLeaf::parse_script`, rejects that script as having a duplicate key.

## Does it matter

Where the leaf is enforced, one BIP 340 signature satisfies both places, so a 2-of-2 needs one signer. No network enforces leaf version 0xc2 in Taproot outputs today, and the SHRINCSNET node treats such leaves as spendable by anyone. Inside the library, the descriptor signer builds a witness while the PSBT finalizer refuses the leaf. Severity: low.

## What would fix it

In `MuxLeaf::multi`, compare the encoded keys (flag byte and 32-byte x-only key), not the descriptor key expressions, and repeat that check after keys are derived.

## Words I introduce

None.

## Where the check runs and what it compares

All line numbers are at `shrincsnet/rust-miniscript-dev` `5365f5e14b8cd98ed564e226441faf93ed03565c` unless stated. Three files cited below are not listed among the pin's paths, so they are given here with blob and permalink instead of in the front matter:

- `src/lib.rs`, blob `6f6218606b9c54b115c3d964f371de85ca2756bd`, L229-232, `ToPublicKey::to_x_only_pubkey`: https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/lib.rs#L229-L232
- `src/miniscript/analyzable.rs`, blob `e8fa65cb7da052e90dcebc6765440c8df98fa6da`, L194-203, `Miniscript::has_repeated_keys`: https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/miniscript/analyzable.rs#L194-L203
- bdk-dev `src/descriptor/mod.rs`, blob `c06a0a7c97daeae2a0b82cdb6bd23ea4d35bacd9`, L305-340, `check_wallet_descriptor`: https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/descriptor/mod.rs#L305-L340

1. **Parsing.** `Tr::parse_tr_script_spend` (`src/descriptor/tr.rs` L670-690) sends a `multi_mux(...)` string to `MuxLeaf::from_str`. `MuxLeaf::from_tree` (`mux.rs` L501-520) parses each non-`shrincs(...)` argument with `Pk::from_str` (`key_from_tree`, L489-498) and calls `MuxLeaf::multi`. No script-context key check runs on mux keys; `Tr::new` applies `Tap::check_pk` only to the internal key (`tr.rs` L261-262). So uncompressed keys are also accepted in a mux leaf, unlike a 0xc0 Taproot leaf.
2. **What equality means.** `MuxLeaf::multi` (L271-275) uses `keys[..i].contains(key)`, which uses the derived `PartialEq` of `MuxKey<Pk>` (L155-161). For `Pk = DescriptorPublicKey`, equality is derived over the whole structure (`key.rs` L19-49, L106-113): the origin `[fingerprint/path]` and whether the key is `SinglePubKey::XOnly` or `SinglePubKey::FullKey`. `DescriptorPublicKey::from_str` (`key.rs` L444-470) turns 64 hex characters into `XOnly` and 66 or 130 characters with prefix 02, 03 or 04 into `FullKey`. Therefore `X`, `02X`, `03X`, `04XY` and `[aaaaaaaa/0]X` are pairwise different to the check. (`03X` is the negated point of `02X`: a different full public key with the same x-only key. Only the x-only key reaches the script, so the result is the same.) `bitcoin::PublicKey` cannot parse the 64-hex form, so for `Descriptor<bitcoin::PublicKey>` only pairs such as `02X`/`03X` or compressed/uncompressed apply.
3. **What is pushed.** `MuxKey::to_bytes` (L205-213) writes `0x02 || pk.to_x_only_pubkey().serialize()`. `ToPublicKey::to_x_only_pubkey` (`lib.rs` L229-232) drops the parity, and `DefiniteDescriptorKey::derive_public_key` (`key.rs` L1038-1046) maps an x-only key to its 02 form. All forms above encode to the same 33 bytes.
4. **No later check.** `Descriptor::at_derivation_index` (`mod.rs` L668-686) calls `translate_pk`; `MuxLeaf::translate_pk` (`mux.rs` L349-360) rebuilds the leaf without calling `multi`. `Tr::sanity_check` (`tr.rs` L349-357) calls `MuxLeaf::sanity_check` (`mux.rs` L340-346), which reruns `multi` on the same key type, so it compares the same way. On `Descriptor<bitcoin::PublicKey>` (after `derived_descriptor`) the `X` and `02X` pair would become equal and be caught, but `X` and `03X`, or `02X` and `04XY`, would not; nothing calls `sanity_check` on the derived descriptor automatically.
5. **bdk-dev relies on it.** `check_wallet_descriptor` (bdk-dev `88a2202a`, `src/descriptor/mod.rs` L305-340) runs `descriptor.sanity_check()` on `Descriptor<DescriptorPublicKey>` with the comment that it will look for duplicated keys. It does not catch these pairs.

## What happens when spending

- **Descriptor satisfier.** `Tr::get_mux_satisfaction` (`tr.rs` L525-543) calls `MuxLeaf::satisfy` (`mux.rs` L389-422), which looks up a signature for each key. `PsbtInputSatisfier::lookup_tap_leaf_script_sig` (`psbt/mod.rs` L261-270) keys the lookup on `(pk.to_x_only_pubkey(), leaf_hash)`, so both places get the same signature, and with `k = 2` the witness carries it twice.
- **PSBT-only finalizer.** `construct_tap_witness` (`psbt/finalizer.rs` L64-85) parses each 0xc2 script with `MuxLeaf::parse_script`. That ends in `MuxLeaf::multi` on `XOnlyPublicKey` keys (`mux.rs` L470-480), which sees two equal keys and returns `None`; the finalizer skips the leaf and, if there is no other route, returns `CouldNotSatisfyTr` (L120-124). The library thus produces an address for a leaf it later refuses to finalize.
- **Updater.** The 0xc2 branch of the PSBT updater (`psbt/mod.rs` L1158-1173) records key origins with `or_insert_with` keyed on the x-only key, so the second origin is silently dropped.

## Does one signature really count twice?

In a script `<0x02||X> OP_CHECKSIG <0x02||X> OP_CHECKSIGADD 2 OP_NUMEQUAL`, both checks verify a BIP 340 signature against the same `X` over the same message. The BIP 340 challenge hashes `R`, the x-only key and the message, nothing about the key's position, so a signature valid for the first place is valid for the second. The reproduction script checks this with a self-written signer. I did not read the CHECKSIG multiplexer draft at its pinned commit (no local copy); the conclusion assumes, as for BIP 342, that its signature message for flag 0x02 has no per-key position field. The earlier coverage note COV-LSE-000040, which read that draft at the same commit, describes the message as the Tapscript extension with `key_version` set to the scheme flag (its reading of the draft's Signature Message section, L126-148), with no position field; this supports the assumption but I did not check it myself. The comment in the PSBT updater (`psbt/mod.rs` L1159-1162) names `key_version` as the field in which these signatures differ from BIP 342 ones; it mentions no position field.

On SHRINCSNET this has no consensus effect: `VerifyWitnessProgram` at `shrincsnet/bitcoin-dev` `d8b78453`, `src/script/interpreter.cpp` L2230-2240, runs only leaf version 0xc0 in witness v1 and returns success for any other leaf version (non-standard under policy).

## Reproduction

`evidence/repro.py` (own code, Python standard library only) and its output `evidence/repro.out`:

```
x-only + compressed: multi(2, ...) accepts; script = 210292d5...8bc9ac210292d5...8bc9ba529c
   pushed keys equal: True
   parse_script on the encoded leaf -> None (duplicate key in multi_mux)
   one BIP 340 signature verifies for key 1 and key 2: [True, True] -> ... == k (2): True
...
two origins, same x-only: multi(2, ...) accepts; ...
same string twice (control): multi(2, ...) rejects: duplicate key in multi_mux
```

The library's own test `tests::invalid_leaves` (`mux.rs` L636-637) checks only the same string twice.

## Contrast with multi_mr

`MrKey` (`mr.rs` L252-266) holds concrete `XOnlyPublicKey`, `ShrincsPk` and `P521Pk` values rather than a generic descriptor key, so `MrLeaf::multi` compares exactly the bytes that go into the script. SHRINCS keys in `multi_mux` are also compared as 48 bytes (`ShrincsPk`, `mux.rs` L81-82), and hex case does not matter because they are parsed to bytes first.

## Suggested fix

In `MuxLeaf::multi` (for `Pk: ToPublicKey`) or in a check run after `translate_pk`, compare `MuxKey::to_bytes()`; for the generic parse step, compare a normalised x-only form where one is available (`DescriptorPublicKey::Single` keys can be normalised at parse time; xpub keys can only be checked after derivation, for example in `at_derivation_index` or in `Tr::sanity_check` on the definite descriptor). Add test cases for `X` with `02X`, `X` with `03X`, `X` with an uncompressed form, and two origins on one key.

## What I did not check

I did not compile or run rust-miniscript-dev or bdk-dev; their behaviour is traced from source and re-implemented in the script. I did not test xpub pairs such as `xpub/1/*` and `[fp/0]xpub/1/*`; from the derived equality over origins they should behave like the two-origin single-key case, but this is not shown. I did not read the CHECKSIG multiplexer draft text at its pin.

## Attribution

- `shrincsnet/rust-miniscript-dev` at commit `5365f5e14b8cd98ed564e226441faf93ed03565c`, https://github.com/shrincsnet/rust-miniscript-dev/tree/5365f5e14b8cd98ed564e226441faf93ed03565c, CC0-1.0. Cited by line; not copied into this repository.
- `shrincsnet/bdk-dev` at commit `88a2202a87c4cce92db474c5c0c4997ada2d4cab`, https://github.com/shrincsnet/bdk-dev/tree/88a2202a87c4cce92db474c5c0c4997ada2d4cab. Cited by line; not copied into this repository.
- `shrincsnet/bitcoin-dev` at commit `d8b78453361927175ce9c3c4465bd9294659f26a`, https://github.com/shrincsnet/bitcoin-dev/tree/d8b78453361927175ce9c3c4465bd9294659f26a, MIT. Cited by line.
