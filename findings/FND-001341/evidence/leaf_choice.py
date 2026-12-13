#!/usr/bin/env python3
"""Model of which P2MR leaf rust-miniscript-dev (5365f5e) picks when a PSBT input holds
signatures for both a 0xc2 (PQC) and a 0xc4 (ECC) leaf.

Reimplements, in my own words, only the size rule: Mr::get_satisfaction and the PSBT finalizer's
construct_mr_witness keep the satisfiable leaf whose witness has the smallest
witness_size = sum(len(item)) + varint(number of items) (util.rs: ItemSize for Vec<u8> is len(),
with no per-item length prefix). Neither looks at the leaf version or at any chain state. Sizes are from the node's doc/p2mr-pqc.md (d8b7845):
P-521 sig 132 B, secp256k1 sig 64 B, SHRINCS sig 548..4619 B stateful, 5777 B stateless,
PQC leaf signatures always end in a sighash byte; ECC ones with SIGHASH_DEFAULT (bdk-dev's
default for the ECC leaf version) have none.
"""

def varint(n):
    return 1 if n < 0xfd else 3 if n <= 0xffff else 5

def push_len(n):  # script push opcode overhead for a key of n bytes (n < 256)
    return 1 if n < 76 else 2

def wit_size(items):
    # The library's witness_size: item lengths plus the varint of the item count.
    return sum(items) + varint(len(items))

KEYS = {
    # name: (encoded key length in script, signature length without sighash byte, pqc?)
    "shrincs": (49, None, True),
    "hybrid(S,P)": (115, 132, True),
    "hybrid(S,P,X)": (147, 132 + 64, True),
    "p521(P)": (66, 132, False),
    "p521(P,X)": (98, 132 + 64, False),
}

def pk_mr_witness(key, depth, shrincs_sig, ecc_sighash_byte=False):
    klen, extra, pqc = KEYS[key]
    script = push_len(klen) + klen + 1
    if pqc:
        sig = (extra or 0) + shrincs_sig + 1
    else:
        sig = extra + (1 if ecc_sighash_byte else 0)
    control = 1 + 32 * depth
    return wit_size([sig, script, control])

def choose(cands):
    # min_by_key keeps the first minimum; construct_mr_witness keeps the first strictly smaller.
    return min(cands, key=lambda c: c[1])

print("== Equal depth 1, both leaves fully signed ==")
for pqc in ["shrincs", "hybrid(S,P)", "hybrid(S,P,X)"]:
    for ecc in ["p521(P)", "p521(P,X)"]:
        for label, s in [("stateful-min", 548), ("stateful-max", 4619), ("stateless", 5777)]:
            p = pk_mr_witness(pqc, 1, s)
            e = pk_mr_witness(ecc, 1, s, ecc_sighash_byte=False)
            winner = choose([("PQC 0xc2", p), ("ECC 0xc4", e)])[0]
            print(f"{pqc:14s} vs {ecc:10s} {label:13s}: PQC {p:5d} B, ECC {e:4d} B -> {winner}")

print()
print("== Smallest ECC depth at which a depth-1 PQC leaf would win (worst case for ECC) ==")
for pqc in ["shrincs", "hybrid(S,P)", "hybrid(S,P,X)"]:
    for ecc in ["p521(P)", "p521(P,X)"]:
        for label, s in [("stateful-min", 548), ("stateless", 5777)]:
            p = pk_mr_witness(pqc, 1, s)
            d = next((d for d in range(1, 129)
                      if pk_mr_witness(ecc, d, s, ecc_sighash_byte=False) > p), None)
            print(f"{pqc:14s} vs {ecc:10s} {label:13s}: ECC leaf must sit at depth >= {d} "
                  f"(max depth 128)")
