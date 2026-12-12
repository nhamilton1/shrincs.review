#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Generator for TVS-000007 (TASK-000305): verify vectors at chosen leaf positions.
#
# Everything here is written from the R1 text (SHRINCS/shrincs-bip 4a01ad5); it imports only the
# standard library and copies no upstream code or vector. It holds
#   - a model of R1 shrincs_verify (stateful and stateless),
#   - a signer for keys whose stateful tree is one WOTS+C leaf at a chosen (depth, index),
#   - the list of vectors.
# All key material is derived from fixed labels with SHA-256, so the set regenerates byte for byte.
#
#   python3 gen.py > vectors.jsonl                      own model only
#   python3 gen.py --r1 <impl/shrincs.py at R1> --node <node driver> > vectors.jsonl
#
# --r1 loads the pinned reference and records its shrincs_verify result for every vector.
# --node runs harness/node_main.cpp (built against the node pin) and records its result.
import argparse
import hashlib
import importlib.util
import json
import subprocess
import sys

TVS = "TVS-000007"
N = 16
FXMSS_HEIGHT, FXMSS_INDEX_BITS = 255, 64
WOTS_C_COUNT, WOTS_C_SUM = 32, 240
TW1, TW2 = 32, 3
TW = TW1 + TW2
XMSS_H, LAYERS, FORS_H, FORS_K = 9, 5, 13, 10
WOTS_TW_SIZE = TW * N
XMSS_SIG = WOTS_TW_SIZE + N * XMSS_H
FORS_DIGEST = (FORS_K * FORS_H + 7) // 8
FORS_SIG = N * FORS_K * (FORS_H + 1)
TREE_BITS = XMSS_H * (LAYERS - 1)
TREE_BYTES, LEAF_BYTES = (TREE_BITS + 7) // 8, (XMSS_H + 7) // 8
SPHX_SIG = N + FORS_SIG + LAYERS * XMSS_SIG
SF_MIN = 1 + N + 1 + 2 + WOTS_C_COUNT * N + N
SF_MAX = 1 + N + 8 + 2 + WOTS_C_COUNT * N + N * FXMSS_HEIGHT
T_TW_HASH, T_TW_PK, T_XMSS, T_FORS, T_FORS_ROOTS = 0, 1, 2, 3, 4
T_C_HASH, T_C_PK, T_FXMSS, T_C_GRIND = 16, 17, 18, 22


def sha(b):
    return hashlib.sha256(b).digest()


def adrs(height, index, typ, w1=0, w2=0, w3=0):
    return bytes([height]) + index.to_bytes(8, "big") + bytes([typ]) + w1.to_bytes(4, "big") + w2.to_bytes(4, "big") + w3.to_bytes(4, "big")


def th(pk_seed, a, m):
    return sha(pk_seed + bytes(48) + a + m)[:N]


def base_2b(x, b, n):
    out, j, bits, total = [], 0, 0, 0
    for _ in range(n):
        while bits < b:
            total = (total << 8) + (x[j] if j < len(x) else 0)
            j += 1
            bits += 8
        bits -= b
        out.append(total >> bits)
        total %= 1 << bits
    return out


def h_grind(pk_seed, h, i, digest, ctr):
    return sha(pk_seed + bytes(48) + adrs(h, i, T_C_GRIND)[:10] + digest + bytes(8) + ctr.to_bytes(2, "big"))[:N]


def h_msg_sf(R, pk_seed, sf_root, h, i, M):
    leaf = bytes([h]) + i.to_bytes(8, "big")
    return sha(R + pk_seed + sha(R + pk_seed + sf_root + leaf + M) + leaf)


def h_msg_sl(R, pk_seed, sl_root, M):
    return sha(R + pk_seed + sha(R + pk_seed + sl_root + M) + bytes(4))


def map_digest(pk_seed, digest, h, i, ctr):
    ix = base_2b(h_grind(pk_seed, h, i, digest, ctr), 4, WOTS_C_COUNT)
    return ix if sum(ix) == WOTS_C_SUM else None


def c_chain(node, s, e, pk_seed, h, i, ci):
    for j in range(s, e):
        node = th(pk_seed, adrs(h, i, T_C_HASH, 0, ci, j), node)
    return node


def wots_c_pk_from_sig(sig, digest, pk_seed, h, i):
    ix = map_digest(pk_seed, digest, h, i, int.from_bytes(sig[:2], "big"))
    if ix is None:
        return None
    pk = b"".join(c_chain(sig[2 + N * k:2 + N * (k + 1)], ix[k], 15, pk_seed, h, i, k) for k in range(WOTS_C_COUNT))
    return th(pk_seed, adrs(h, i, T_C_PK), pk)


def climb(node, leaf_index, leaf_height, auth, pk_seed):
    """Hash a leaf value up to the FXMSS root through its sibling values."""
    for level in range(FXMSS_HEIGHT - leaf_height):
        anc = leaf_index >> level
        a = adrs(leaf_height + level + 1, anc >> 1, T_FXMSS)
        sib = auth[level * N:(level + 1) * N]
        node = th(pk_seed, a, node + sib) if anc % 2 == 0 else th(pk_seed, a, sib + node)
    return node


def fxmss_pk_from_sig(leaf_index, leaf_height, sig, digest, pk_seed):
    node = wots_c_pk_from_sig(sig[:2 + WOTS_C_COUNT * N], digest, pk_seed, leaf_height, leaf_index)
    if node is None:
        return None
    return climb(node, leaf_index, leaf_height, sig[2 + WOTS_C_COUNT * N:], pk_seed)


def tw_pk_from_sig(sig, message, pk_seed, layer, tree, kp):
    ix = base_2b(message, 4, TW1)
    cs = TW1 * 15 - sum(ix)
    chk = [0] * TW2
    for i in range(TW2):
        chk[TW2 - 1 - i] = (cs >> (4 * i)) % 16
    ix = ix + chk
    parts = []
    for i in range(TW):
        node = sig[i * N:(i + 1) * N]
        for j in range(ix[i], 15):
            node = th(pk_seed, adrs(layer, tree, T_TW_HASH, kp, i, j), node)
        parts.append(node)
    return th(pk_seed, adrs(layer, tree, T_TW_PK, kp), b"".join(parts))


def xmss_pk_from_sig(kp, sig, message, pk_seed, layer, tree):
    node = tw_pk_from_sig(sig[:WOTS_TW_SIZE], message, pk_seed, layer, tree, kp)
    auth = sig[WOTS_TW_SIZE:]
    for k in range(XMSS_H):
        a = adrs(layer, tree, T_XMSS, 0, k + 1, kp >> (k + 1))
        sib = auth[k * N:(k + 1) * N]
        node = th(pk_seed, a, sib + node) if (kp >> k) % 2 == 1 else th(pk_seed, a, node + sib)
    return node


def fors_pk_from_sig(sig, md, pk_seed, tree, kp):
    idx = base_2b(md, FORS_H, FORS_K)
    roots = []
    for i in range(FORS_K):
        off = i * N * (FORS_H + 1)
        t = i * (1 << FORS_H) + idx[i]
        node = th(pk_seed, adrs(0, tree, T_FORS, kp, 0, t), sig[off:off + N])
        for j in range(FORS_H):
            a = adrs(0, tree, T_FORS, kp, j + 1, t >> (j + 1))
            sib = sig[off + N * (j + 1):off + N * (j + 2)]
            node = th(pk_seed, a, sib + node) if (t >> j) % 2 == 1 else th(pk_seed, a, node + sib)
        roots.append(node)
    return th(pk_seed, adrs(0, tree, T_FORS_ROOTS, kp), b"".join(roots))


def slh_verify(message, sig, ctx, pk_seed, sl_root):
    if len(sig) != SPHX_SIG:
        return False
    M = bytes([0, len(ctx)]) + ctx + message
    R, fors, ht = sig[:N], sig[N:N + FORS_SIG], sig[N + FORS_SIG:]
    d = h_msg_sl(R, pk_seed, sl_root, M)
    tree = int.from_bytes(d[FORS_DIGEST:FORS_DIGEST + TREE_BYTES], "big") % (1 << TREE_BITS)
    leaf = int.from_bytes(d[FORS_DIGEST + TREE_BYTES:FORS_DIGEST + TREE_BYTES + LEAF_BYTES], "big") % (1 << XMSS_H)
    node = fors_pk_from_sig(fors, d[:FORS_DIGEST], pk_seed, tree, leaf)
    for j in range(LAYERS):
        node = xmss_pk_from_sig(leaf, ht[j * XMSS_SIG:(j + 1) * XMSS_SIG], node, pk_seed, j, tree)
        leaf = tree % (1 << XMSS_H)
        tree >>= XMSS_H
    return node == sl_root


def verify(message, sig, ctx, pubkey, range_check=True):
    """R1 shrincs_verify. range_check=False drops the leaf-index range check, to show which
    vectors only that check rejects."""
    if len(ctx) > 255 or len(pubkey) != 48 or len(sig) == 0:
        return False
    pk_seed, sl_root, sf_root = pubkey[:16], pubkey[16:32], pubkey[32:]
    ind = sig[0]
    if ind == FXMSS_HEIGHT:
        return slh_verify(sf_root + message, sig[1:], ctx, pk_seed, sl_root)
    if not SF_MIN <= len(sig) <= SF_MAX:
        return False
    R = sig[1:17]
    depth = FXMSS_HEIGHT - ind
    isz = (min(depth, FXMSS_INDEX_BITS) + 7) // 8
    leaf_index = int.from_bytes(sig[17:17 + isz], "big")
    if range_check and depth < FXMSS_INDEX_BITS and leaf_index >= (1 << depth):
        return False
    fsig = sig[17 + isz:]
    if len(fsig) != 2 + WOTS_C_COUNT * N + depth * N:
        return False
    bound = bytes([0, len(ctx)]) + ctx + sl_root + message
    digest = h_msg_sf(R, pk_seed, sf_root, ind, leaf_index, bound)
    root = fxmss_pk_from_sig(leaf_index, ind, fsig, digest, pk_seed)
    return root is not None and root == sf_root


# ---- single-leaf keys -------------------------------------------------------------------------

def prf(label, n=0):
    return sha(f"{TVS}|{label}|{n}".encode())[:N]


def index_size(depth):
    return (min(depth, FXMSS_INDEX_BITS) + 7) // 8


class LeafKey:
    """A key whose stateful tree is one WOTS+C leaf at (height 255 - depth, index), joined to the
    root through fixed sibling values. The stateless root is a fixed value with no tree behind it.
    in_range=False allows an index of 2**depth or more: the hashes are still defined, and only
    the range check of shrincs_verify tells such a key apart."""

    def __init__(self, depth, index, in_range=True):
        assert 1 <= depth <= 255 and 0 <= index < (1 << (8 * index_size(depth)))
        assert not in_range or index < (1 << min(depth, 64))
        self.depth, self.index, self.h = depth, index, FXMSS_HEIGHT - depth
        self.name = f"d{depth}-i{index}"
        lab = "key " + self.name
        self.pk_seed, self.sl_root = prf(lab + " pk_seed"), prf(lab + " sl_root")
        self.sks = [prf(lab + " sk", k) for k in range(WOTS_C_COUNT)]
        self.auth = b"".join(prf(lab + " sibling", level) for level in range(depth))
        ends = b"".join(c_chain(self.sks[k], 0, 15, self.pk_seed, self.h, index, k) for k in range(WOTS_C_COUNT))
        leaf = th(self.pk_seed, adrs(self.h, index, T_C_PK), ends)
        self.sf_root = climb(leaf, index, self.h, self.auth, self.pk_seed)
        self.pubkey = self.pk_seed + self.sl_root + self.sf_root

    def valid_counters(self, message, ctx=b"", tag="R"):
        R = prf("key " + self.name + " " + tag)
        digest = h_msg_sf(R, self.pk_seed, self.sf_root, self.h, self.index, bytes([0, len(ctx)]) + ctx + self.sl_root + message)
        return R, digest, [c for c in range(1 << 16) if map_digest(self.pk_seed, digest, self.h, self.index, c)]

    def sign(self, message, ctx=b"", which=0, tag="R"):
        """which: position in the ascending list of valid counters (0 = lowest, what a signer uses)."""
        R, digest, counters = self.valid_counters(message, ctx, tag)
        ctr = counters[which]
        return self.assemble(R, ctr, map_digest(self.pk_seed, digest, self.h, self.index, ctr))

    def assemble(self, R, ctr, ix):
        chains = b"".join(c_chain(self.sks[k], 0, ix[k], self.pk_seed, self.h, self.index, k) for k in range(WOTS_C_COUNT))
        return bytes([self.h]) + R + self.index.to_bytes(index_size(self.depth), "big") + ctr.to_bytes(2, "big") + chains + self.auth


# ---- the vectors ------------------------------------------------------------------------------

MSG = sha(f"{TVS} message".encode())
V_WIDTH = "impl/shrincs.py:1946-1947 (index width) and :1950 (range check); SHRINCS.md:2281 (the verifier is agnostic to the shape)"
V_RANGE = "impl/shrincs.py:1950 (leaf_index >= 2**leaf_depth returns False below depth 64); :1341-1342 (fxmss_pubkey_from_sig is defined for every leaf_index, shrincs_verify rejects first)"
V_LEN = "impl/shrincs.py:1956-1957 (exact FXMSS signature length) and the entry assertion of fxmss_pubkey_from_sig, :1347"
V_SIZE = "impl/shrincs.py:1940-1941 (stateful size limits 548 to 4619)"
V_CTR = "SHRINCS.md:1629-1630 (the verifier rejects counters that do not map to a constant-sum index set and accepts every counter that does); impl/shrincs.py:848-853"
V_ROOT = "impl/shrincs.py:1966-1970 (the recomputed root must equal sf_root)"

keys, rows = {}, []


def key(depth, index, in_range=True):
    k = keys.get((depth, index))
    if k is None:
        k = keys[(depth, index)] = LeafKey(depth, index, in_range)
        k.in_range = in_range
    return k


def pw(i):
    """Readable name for an index."""
    for e in range(8, 65):
        if i == 1 << e:
            return f"2p{e}"
        if i == (1 << e) - 1:
            return f"2p{e}m1"
        if i == (1 << e) + 1:
            return f"2p{e}p1"
    return str(i)


def add(vid, k, sig, expected, reason, note, message=MSG, ctx=b"", extra=None):
    row = {"id": f"{TVS}/305-{vid}", "key": k.name, "message": message, "ctx": ctx, "sig": sig, "pubkey": k.pubkey,
           "expected": expected, "reason": reason, "note": note, "extra": extra or {}}
    rows.append(row)


def build():
    # A. Valid signatures at each index width, with the high bytes of the index in use.
    for depth, index in [(1, 0), (1, 1), (8, 255), (9, 256), (9, 511), (16, 65535), (17, 65536), (24, (1 << 24) - 1),
                         (25, 1 << 24), (32, (1 << 32) - 1), (33, 1 << 32), (33, (1 << 33) - 1), (40, (1 << 40) - 1),
                         (41, 1 << 40), (48, (1 << 48) - 1), (49, 1 << 48), (56, (1 << 56) - 1), (57, 1 << 56),
                         (63, (1 << 63) - 1), (64, 1 << 63), (64, (1 << 64) - 1), (65, (1 << 64) - 1), (100, 5),
                         (255, (1 << 64) - 1)]:
        k = key(depth, index)
        add(f"pos-d{depth}-i{pw(index)}", k, k.sign(MSG), True, V_WIDTH,
            f"valid: leaf depth {depth}, index {index}, {index_size(depth)}-byte index field, {len(k.sign(MSG))} bytes")
    k = key(40, (1 << 32) + 1)
    c255 = bytes(range(255))
    add("pos-d40-i2p32p1-ctx255", k, k.sign(MSG, c255), True, V_WIDTH, "valid: index 2**32 + 1 with a 255-byte context", ctx=c255)
    k = key(64, 1 << 32)
    m228 = b"".join(sha(f"{TVS} message {n}".encode()) for n in range(8))[:228]
    add("pos-d64-i2p32-msg228", k, k.sign(m228), True, V_WIDTH,
        "valid: index 2**32 with a 228-byte message (the length a P2MR key of type 0x07 signs)", message=m228)

    # B. Keys placed at an out-of-range position. The signature is consistent with the key, so a
    #    verifier without the range check accepts; R1 rejects on the range check alone.
    for depth, index in [(1, 2), (1, 255), (7, 128), (7, 255), (9, 512), (9, 65535), (17, 1 << 17), (25, 1 << 25),
                         (33, 1 << 33), (41, 1 << 41), (49, 1 << 49), (57, 1 << 57), (63, 1 << 63), (63, (1 << 64) - 1)]:
        k = key(depth, index, in_range=False)
        sig = k.sign(MSG)
        assert verify(MSG, sig, b"", k.pubkey, range_check=False) and not verify(MSG, sig, b"", k.pubkey)
        add(f"range-d{depth}-i{pw(index)}", k, sig, False, V_RANGE,
            f"key built at depth {depth}, index {index} (2**{depth} = {1 << depth} or more): self-consistent, rejected only by the range check",
            extra={"accepted_without_range_check": True})

    # C. Signature length and index width on entry.
    k = key(33, 5)
    s = k.sign(MSG)
    add("len-d33-i5-valid", k, s, True, V_WIDTH, "valid base signature for this group: depth 33, index 5, index bytes 00 00 00 00 05")
    add("len-d33-index-4-bytes", k, s[:17] + s[18:], False, V_LEN, "the index sent in 4 bytes (leading zero byte removed), as a 32-bit index field would encode it")
    add("len-d33-index-6-bytes", k, s[:17] + b"\x00" + s[17:], False, V_LEN, "the index sent in 6 bytes (one zero byte added in front)")
    add("len-d33-plus-1", k, s + b"\x00", False, V_LEN, "one zero byte appended")
    add("len-d33-minus-1", k, s[:-1], False, V_LEN, "last byte removed")
    add("len-d33-minus-node", k, s[:-16], False, V_LEN, "last authentication node removed")
    add("len-d33-plus-node", k, s + bytes(16), False, V_LEN, "one all-zero authentication node appended")
    add("len-d33-as-d34", k, bytes([s[0] - 1]) + s[1:], False, V_LEN, "indicator changed to depth 34, body unchanged")
    add("len-d33-as-d32", k, bytes([s[0] + 1]) + s[1:], False, V_LEN, "indicator changed to depth 32 (4-byte index field), body unchanged")
    add("len-d33-as-stateless", k, b"\xff" + s[1:], False, "impl/shrincs.py:1932-1935 and :1671-1672 (indicator 255 is a stateless signature, which must be 5777 bytes)",
        "indicator changed to 255, body unchanged")
    k = key(255, (1 << 64) - 1)
    add("size-d255-plus-1", k, k.sign(MSG) + b"\x00", False, V_SIZE, "the largest valid signature (4619 bytes) with one byte appended: 4620 bytes")
    k = key(1, 1)
    add("size-d1-minus-1", k, k.sign(MSG)[:-1], False, V_SIZE, "the smallest valid signature (548 bytes) with the last byte removed: 547 bytes")

    # D. WOTS+C counters. One key signs the same digest with several counters: a test key only,
    #    a real signer must never do this (SHRINCS.md:1630).
    k = key(9, 300)
    R, digest, counters = k.valid_counters(MSG)
    lowest, second, highest = counters[0], counters[1], counters[-1]
    invalid = next(c for c in range(1 << 16) if c not in set(counters))
    ix = lambda c: map_digest(k.pk_seed, digest, k.h, k.index, c)
    s_low = k.assemble(R, lowest, ix(lowest))
    info = {"valid_counters_below_65536": len(counters), "lowest": lowest, "second": second, "highest": highest}
    add("ctr-lowest", k, s_low, True, V_CTR, f"counter {lowest}, the lowest valid one (what a signer produces)", extra=info)
    add("ctr-second", k, k.assemble(R, second, ix(second)), True, V_CTR, f"counter {second}, the second valid one, with its own chain values: accepted")
    add("ctr-highest", k, k.assemble(R, highest, ix(highest)), True, V_CTR, f"counter {highest}, the highest valid 16-bit one, with its own chain values: accepted")
    add("ctr-invalid", k, s_low[:19] + invalid.to_bytes(2, "big") + s_low[21:], False, V_CTR,
        f"the lowest-counter signature with the counter replaced by {invalid}, whose digits do not sum to 240")
    add("ctr-swapped", k, s_low[:19] + second.to_bytes(2, "big") + s_low[21:], False, V_ROOT,
        f"the chain values of counter {lowest} sent with counter {second}: a valid counter, but the wrong chain positions")

    # E. A valid signature presented at another position.
    k = key(9, 256)
    s = k.sign(MSG)
    add("move-d9-i256-to-257", k, s[:17] + (257).to_bytes(2, "big") + s[19:], False, V_ROOT, "index rewritten from 256 to its sibling 257")
    add("move-d9-i256-to-1", k, s[:17] + (1).to_bytes(2, "big") + s[19:], False, V_ROOT, "index rewritten from 256 (bytes 01 00) to 1 (bytes 00 01): the two bytes swapped")
    k = key(64, (1 << 64) - 1)
    s = k.sign(MSG)
    add("move-d64-i2p64m1-to-2p32m1", k, s[:17] + ((1 << 32) - 1).to_bytes(8, "big") + s[25:], False, V_ROOT,
        "index rewritten from 2**64 - 1 to 2**32 - 1: the value a decoder that keeps only the low 32 bits would use")
    k = key(33, 1 << 32)
    s = k.sign(MSG)
    add("move-d33-i2p32-to-0", k, s[:17] + bytes(5) + s[22:], False, V_ROOT,
        "index rewritten from 2**32 to 0: the value a decoder that keeps only the low 32 bits would use")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--r1", help="path to impl/shrincs.py at the R1 pin")
    ap.add_argument("--f6", help="path to test/functional/test_framework/crypto/shrincs.py of the node pin: its copy of the reference at f6ec72b")
    ap.add_argument("--node", help="path to the built harness/node_main driver")
    args = ap.parse_args()
    build()
    own = [verify(r["message"], r["sig"], r["ctx"], r["pubkey"]) for r in rows]
    assert own == [r["expected"] for r in rows], "own model disagrees with the expected column"
    ref = node = f6 = None

    def run_reference(name, path):
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        sys.modules[name] = mod
        spec.loader.exec_module(mod)
        return [bool(mod.shrincs_verify(r["message"], r["sig"], r["ctx"], r["pubkey"])) for r in rows]

    if args.r1:
        ref = run_reference("r1ref", args.r1)
    if args.f6:
        f6 = run_reference("f6ref", args.f6)
    if args.node:
        hx = lambda b: b.hex() if b else "-"
        inp = "".join(f"{hx(r['pubkey'])} {hx(r['message'])} {hx(r['ctx'])} {hx(r['sig'])}\n" for r in rows)
        out = subprocess.run([args.node], input=inp, capture_output=True, text=True, check=True).stdout.split()
        assert len(out) == len(rows)
        node = [x == "1" for x in out]
    dump = lambda o: print(json.dumps(o, separators=(",", ":")))
    for k in keys.values():
        dump({"format": "shrincs-vector/1", "kind": "key", "key": k.name, "shape": "single WOTS+C leaf (custom shape, one leaf)",
              "leaf_depth": k.depth, "leaf_height": k.h, "leaf_index": str(k.index), "position_in_range": k.in_range, "pubkey": k.pubkey.hex()})
    for n, r in enumerate(rows):
        observed = {"own_model": own[n]}
        if ref is not None:
            observed["r1_reference"] = ref[n]
        if f6 is not None:
            observed["node_python_reference"] = f6[n]
        if node is not None:
            observed["node"] = node[n]
        o = {"format": "shrincs-vector/1", "id": r["id"], "op": "verify",
             "input": {"key": r["key"], "message": r["message"].hex(), "signature": r["sig"].hex(), "ctx": r["ctx"].hex(), "pubkey": r["pubkey"].hex()},
             "expected": r["expected"], "reason": r["reason"], "note": r["note"], "observed": observed}
        o.update(r["extra"])
        dump(o)
    bad = [r["id"] for n, r in enumerate(rows) if any(col and col[n] != r["expected"] for col in (ref, f6, node))]
    print(f"{len(keys)} keys, {len(rows)} vectors ({sum(own)} valid); r1 run: {ref is not None}; node run: {node is not None}; "
          f"disagreements with expected: {bad}", file=sys.stderr)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
