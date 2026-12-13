---
id: "FND-002574"
type: "finding"
title: "P2MR leaf-script PSBT keys for leaves deeper than 31 cannot be parsed back, so the whole PSBT fails to deserialize"
summary: "The p2mr subtypes cannot collide. But a leaf-script key holds the whole control block (1 + 32d bytes), and rust-bitcoin 0.32 reads at most 1024 bytes of proprietary key data. Any mr() tree with a leaf at depth 32 to 128 yields a PSBT that serializes but never parses back."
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
    lines: "128-143"
    symbol: "MR_MAX_DEPTH; PSBT_P2MR_PREFIX; PSBT_P2MR_LEAF_SCRIPT_SUBTYPE; PSBT_P2MR_SIG_SUBTYPE"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L128-L143"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "350-375"
    symbol: "MrKey::to_bytes"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L350-L375"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "444-452"
    symbol: "MrKey::psbt_sig_key"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L444-L452"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "852-887"
    symbol: "verify_p2mr_commitment; psbt_leaf_script_key"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L852-L887"
  - pin: "PIN-R1-net-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "0c4f5d64599007ab1430218d594e7534c4b8be5a"
    lines: "914-947"
    symbol: "Mr::new; Mr::leaves"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/descriptor/mr.rs#L914-L947"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/mod.rs"
    blob: "9f57a3dc1693fd8447c52ba7198b9eb49b76bd27"
    lines: "272-288"
    symbol: "PsbtInputSatisfier::lookup_shrincs_sig; lookup_mr_sig"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/mod.rs#L272-L288"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/mod.rs"
    blob: "9f57a3dc1693fd8447c52ba7198b9eb49b76bd27"
    lines: "1250-1260"
    symbol: "update_item_with_descriptor_helper (Descriptor::Mr arm)"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/mod.rs#L1250-L1260"
  - pin: "PIN-R1-net-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "09a92efde269cf0e2e97b9d30bd95602b57f3bac"
    lines: "372-405"
    symbol: "construct_mr_witness"
    permalink: "https://github.com/shrincsnet/rust-miniscript-dev/blob/5365f5e14b8cd98ed564e226441faf93ed03565c/src/psbt/finalizer.rs#L372-L405"
  - pin: "PIN-R1-net-wallet"
    path: "src/p2mr/mod.rs"
    blob: "12f145413f5d8f2e7dcca5eb236260eee36381f1"
    lines: "199-229"
    symbol: "input_leaves; has_leaves"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/p2mr/mod.rs#L199-L229"
  - pin: "PIN-R1-net-wallet"
    path: "src/wallet/mod.rs"
    blob: "4c8fa002cf9702d5083f42ec304a3e9823705ce6"
    lines: "1740-1760"
    symbol: "Wallet::finalize_psbt (proprietary clean-up)"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/mod.rs#L1740-L1760"
  - pin: "PIN-R1-net-node"
    path: "src/script/interpreter.h"
    blob: "edd2912195585fd0d795dcefb7c6104d75c8eff9"
    lines: "257-262"
    symbol: "TAPROOT_CONTROL_MAX_NODE_COUNT; P2MR_CONTROL_MAX_SIZE"
    permalink: "https://github.com/shrincsnet/bitcoin-dev/blob/d8b78453361927175ce9c3c4465bd9294659f26a/src/script/interpreter.h#L257-L262"
links:
  - type: "about"
    target: "COD-net-miniscript-psbt-leaves"
  - type: "about"
    target: "COD-net-miniscript-psbt-signatures"
  - type: "about"
    target: "COD-net-miniscript-psbt-mr-witness"
finding_type: "impl-bug"
claim: "For an mr() descriptor with any leaf at depth 32 to 128 (allowed by Mr::new and by consensus), update_input_with_descriptor stores a 1 + 32d byte control block (at least 1,025 bytes) as p2mr subtype 0x00 key data. rust-bitcoin 0.32 reads at most 1,024 bytes of proprietary key data, so Psbt::deserialize and Psbt::from_str reject the whole PSBT, although Psbt::serialize wrote it. A PSBT then cannot pass between signers. The subtypes themselves never collide."
targets: ["COD-net-miniscript-psbt-leaves", "COD-net-miniscript-psbt-signatures", "COD-net-miniscript-psbt-mr-witness"]
claimed_severity: "low"
severity_argument: "policy/severity.yaml `low`: edge-case non-interoperability with no security effect. A PSBT for a deep tree cannot be exchanged in serialized form, which fails closed (parse error). No signature is accepted wrongly, no funds or SHRINCS counters are at risk, and in-process signing and finalizing still work. Trees deeper than 31 are uncommon but legal under Mr::new and consensus."
assumptions:
  - "The PSBT is exchanged in serialized form (binary or base64) and parsed with rust-bitcoin 0.32.x, the major version rust-miniscript-dev pins in Cargo.toml (`bitcoin = 0.32.6`). I checked 0.32.8 and 0.32.102 from the local cargo registry; both have the 1,024-byte cap."
  - "The descriptor has at least one leaf at depth 32 or more, for example a caterpillar tree of 33 or more leaves, or a weighted tree with a rarely used leaf."
evidence: "Reproduction in evidence/main.rs (own code, rust-bitcoin =0.32.8, offline build, rustc 1.94.0). It builds the same ProprietaryKey that psbt_leaf_script_key builds (prefix p2mr, subtype 0x00, key = control block) and round-trips a PSBT. Depths 1, 30 and 31 (33 to 993 bytes) parse back equal; depths 32, 33, 64 and 128 (1,025 to 4,097 bytes) fail with ParseFailed(data not consumed entirely). Output in evidence/output.txt."
finder_confidence: 0.9
prior_art: "Searched findings/, graveyard/ and leads/ for proprietary, read_to_limit, 1024/1025, deserialize and control-block size. GRV-000778, GRV-000780 and GRV-000836 cover injected leaf entries and identical key construction in bdk-dev and miniscript; FND-001018, FND-001305, FND-001306 and FND-001415 cover signature values. None covers the key-data size cap or PSBT round trips for deep trees."
task: "TASK-003461"
lease: "LSE-003424"
follow_ups:
  - title: "Should P2MR PSBT leaf-script entries move to a key that holds the leaf hash or a value-side control block?"
    question: "The p2mr subtype 0x00 key stores the full control block (up to 4,097 bytes) as key data. BIP 371 does the same for Taproot, but rust-bitcoin decodes PSBT_IN_TAP_LEAF_SCRIPT through its own type with no 1,024-byte cap, while proprietary keys go through ProprietaryKey::consensus_decode with one. Which P2MR PSBT key layout keeps every consensus-valid depth (up to 128) parseable in common PSBT libraries (rust-bitcoin, Bitcoin Core, others), and do any SHRINCSNET PSBT tools (MCP server, web wallet) already exchange deep-tree PSBTs?"
    why: "A layout that only works below depth 32 caps multi-party and hardware-signer P2MR flows at a depth much lower than consensus allows. Changing the layout later breaks every PSBT made with the current one."
    targets: ["COD-net-miniscript-psbt-leaves", "COD-net-miniscript-psbt-mr-witness"]
    severity_guess: "low"
    suggested_kind: "lead-research"
---

# Deep P2MR leaves make the PSBT fail to parse back

This answers TASK-003461. The question was whether the `p2mr` leaf-script entries (subtype `0x00`) and
signature entries (subtype `0x01`) can collide, and what happens to entries with unknown subtypes.
The direct answer is **no collision** (section 1). While checking how the key data is parsed I found
a separate parsing defect in the same leaf-script entry (section 2). That defect is the finding.

## 1. The subtypes do not collide (the question's answer)

**Key identity includes the subtype.** rust-bitcoin's `ProprietaryKey` has three fields: `prefix`,
`subtype` and `key`. It derives `Ord`, and `Input::proprietary` is a `BTreeMap` keyed on all three.
Two entries that differ only in subtype are two map entries. My reproduction inserts the same
33-byte key data under subtypes `0x00`, `0x01` and `0x02`, round-trips the PSBT, and gets three
separate entries back (`evidence/output.txt`, last lines).

**Every reader checks prefix and subtype.**

| Reader | Pin and lines | How it selects entries |
|---|---|---|
| `PsbtInputSatisfier::lookup_mr_sig` | PIN-R1-net-miniscript `src/psbt/mod.rs` L283-288 | exact `get(&key.psbt_sig_key(lh))`; the key is built with prefix `p2mr` and subtype `0x01` (`mr.rs` L444-452) |
| `PsbtInputSatisfier::lookup_shrincs_sig` | same file, L272-281 | exact `get` on prefix `shrincs`, subtype `0x00`, 48-byte key + 32-byte leaf hash (`mux.rs` L64-71, L104-116) |
| `construct_mr_witness` | PIN-R1-net-miniscript `src/psbt/finalizer.rs` L380-381 | iterates, `continue`s unless `prefix == p2mr && subtype == 0x00`, then requires `verify_p2mr_commitment` to succeed |
| `input_leaves`, `has_leaves` | PIN-R1-net-wallet `src/p2mr/mod.rs` L206-211, L224-229 | filters on `prefix == p2mr && subtype == 0x00` |
| bdk-dev signers | `src/p2mr/mod.rs` L444, L468; `src/shrincs/signer.rs` L332, L359 | exact `get`/`insert` on the built key |

None of them matches on the prefix alone. An entry under `p2mr` or `shrincs` with subtype
`0x02..0xff` is never read as a leaf or a signature. It is carried through untouched until
finalization. bdk-dev's `Wallet::finalize_psbt` then removes **every** `p2mr` and `shrincs` entry
whatever its subtype (`src/wallet/mod.rs` L1742-1745). That drops an unknown third-party subtype too.
These two prefixes belong to this protocol, and dropping the entries happens after the witness is
final, so I do not count it as a defect.

**No collision within subtype `0x01`.** The key data is `MrKey::to_bytes() || leaf_hash`, and
the leaf hash is always 32 bytes. `to_bytes` (`mr.rs` L350-375) gives a distinct length for each
variant: SHRINCS 1+48 = 49, P-521 66, P-521+secp256k1 66+32 = 98, hybrid 1+48+66 = 115, hybrid+secp256k1
1+48+66+32 = 147. Equal key data therefore implies the same variant and the same key bytes.

Two earlier null results agree with this part: GRV-000778 (injected leaf entries are ignored) and
GRV-000780 (bdk-dev and miniscript build the keys with the same code).

## 2. The defect: key data longer than 1,024 bytes

**What is stored.** `psbt_leaf_script_key` (`mr.rs` L880-887) puts the whole serialized control
block into the proprietary key data. That is one byte `leaf_version | 1`, then 32 bytes for each level
of depth. `Mr::leaves` (L937-947) builds one for every leaf. `update_input_with_descriptor` inserts
all of them into the input (`src/psbt/mod.rs` L1250-1260). The control block for depth `d` is
therefore `1 + 32d` bytes.

**What depths are allowed.** `Mr::new` rejects only depth 0 and depth over `MR_MAX_DEPTH = 128`
(`mr.rs` L129, L914-928). `verify_p2mr_commitment` accepts up to 128 (L864). The node accepts P2MR
control blocks up to `P2MR_CONTROL_MAX_SIZE = 1 + 32 * 128 = 4097` bytes (PIN-R1-net-node
`src/script/interpreter.h` L257-262, `interpreter.cpp` L2260).

**What rust-bitcoin reads back.** This is third-party code and not a SHRINCS pin, so these citations have no blob or permalink. They are line ranges checked against the unpacked crates.io
release `bitcoin 0.32.8`, `src/psbt/raw.rs` L158-173. `ProprietaryKey::consensus_decode`
reads the prefix and the one-byte subtype. It then reads the rest of the key data with
`read_to_limit(&mut key, 1024)`, which stops after 1,024 bytes without an error. `ProprietaryKey::try_from(Key)`
(L193-199) calls `encode::deserialize`, which fails if any bytes are left
(`src/consensus/encode.rs` L159-168: "data not consumed entirely when explicitly deserializing").
`Input::insert_pair` returns that error for `PSBT_IN_PROPRIETARY` (`src/psbt/map/input.rs` L356-363),
so the whole `Psbt::deserialize` fails. `Psbt::from_str`, the base64 path, calls the same function
(`src/psbt/mod.rs` L1255-1262). Release 0.32.102 in the same registry has the same call at
`raw.rs` L171. `Psbt::serialize` has no matching limit, so the library writes a PSBT that it then
refuses to read.

**Threshold.** `1 + 32d <= 1024` holds only for `d <= 31`. Depth 31 gives 993 bytes, which works. Depth 32
gives 1,025 bytes, which fails. Every depth from 32 to 128, which consensus permits, fails.

**Reproduction** (`evidence/main.rs`, my own code; `evidence/Cargo.toml` pins `bitcoin = "=0.32.8"`). The block below is a shortened excerpt: it shows depths 31, 32 and 128 and the signature-key line. The depth-128 error text is shortened to `...` and is identical to the depth-32 one. The full output, including depths 1, 30, 33 and 64 and the subtype-separation lines, is in `evidence/output.txt`:

```
cargo run --offline -q
leaf-script key depth= 31 cb_len= 993 serialize_ok=true deserialize=ok equal=true
leaf-script key depth= 32 cb_len=1025 serialize_ok=true deserialize=ERR ConsensusEncoding(ParseFailed("data not consumed entirely when explicitly deserializing"))
leaf-script key depth=128 cb_len=4097 serialize_ok=true deserialize=ERR ConsensusEncoding(ParseFailed(...))
sig key 179 bytes round trip ok=true
```

The script reimplements the three-field key that `psbt_leaf_script_key` builds. It does not compile
rust-miniscript-dev or bdk-dev; the brief does not allow running those suites. The step from descriptor to key
is shown by the code citations above, not by a run.

**Effect.** For an affected descriptor, `update_input_with_descriptor` adds the deep leaf's entry
to the input, next to the shallow ones. From then on the PSBT cannot be parsed back by rust-bitcoin 0.32,
even when the parties plan to spend a shallow leaf. Single-process sign-and-finalize in memory still
works. Passing the PSBT to a co-signer, a hardware signer or another process as bytes or base64 does not.
The failure is a parse error, so nothing is signed wrongly and no SHRINCS counter is spent. Signature
keys (at most 147 + 32 = 179 bytes) are far below the cap and are not affected.

**Severity.** Low (`policy/severity.yaml`: "edge-case non-interoperability with no security effect").
It is not the out-of-scope third-party zero-day row: the 1,024-byte cap is documented rust-bitcoin behaviour.
The defect is that rust-miniscript-dev stores up to 4,097 bytes in a field its own direct dependency
(`bitcoin = 0.32.6` in its Cargo.toml) caps at 1,024. The fix belongs in rust-miniscript-dev's key layout or
depth limit, not in rust-bitcoin, so this is not a bug in unrelated third-party software.

**Possible fixes** (not tested): reject `Mr::new` trees deeper than 31 when PSBT support is
wanted; or key the leaf entry by the 32-byte leaf hash and move the control block into the value.

## What I did not check

- I did not run rust-miniscript-dev or bdk-dev code, as the brief requires. Descriptor-level behaviour is from reading
  the source.
- I did not check PSBT parsers other than rust-bitcoin 0.32 (for example Bitcoin Core's), or whether any
  SHRINCSNET tool exchanges P2MR PSBTs for trees deeper than 31.
- I did not check whether rust-bitcoin's later major versions keep the cap.
