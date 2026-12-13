# Mutation harness for TASK-003097 (written for this task; it copies no upstream function bodies:
# mutants wrap or replace the reference functions by monkeypatching).
# Imports the pinned R1 reference impl/shrincs.py read-only, rebuilds both official CSV files
# with my own writer, checks them against the committed .fp fingerprints, then re-runs the
# generation under plausible implementation mistakes ("mutants") and reports which mutants
# leave both fingerprints unchanged. For each survivor it also shows one input that separates
# it from the reference.
#
# usage: python3 -I mutants.py <path-to-shrincs-bip-pin>
import sys, csv, io, hashlib, time, functools
from binascii import hexlify, unhexlify

PIN = sys.argv[1]
sys.path.insert(0, PIN)
from impl import shrincs as S  # noqa: E402

REF_FP = {
    'keygen': open(f'{PIN}/vectors/keygen.csv.fp').read().strip(),
    'sigs': open(f'{PIN}/vectors/signatures_valid.csv.fp').read().strip(),
}

# Inputs are read from the pinned generator module (tools/gen_test_vectors.py L26-33, L71-167),
# so this file restates no upstream constants. Importing it only defines its input lists.
from tools import gen_test_vectors as G  # noqa: E402
KEYGEN_INPUTS = [(i.seed, 1 if i.balanced else 0, i.depth) for i in G.KEYGEN_TEST_VEC_INPUTS]
SIGN_INPUTS = [(i.seckey, i.state_ctr) for i in G.SIGNATURES_VALID_TEST_VEC_INPUTS]
assert all(i.message == b"hello" and i.ctx == b"" and i.opt_rand is None for i in G.SIGNATURES_VALID_TEST_VEC_INPUTS)
SK_U6 = SIGN_INPUTS[0][0]                                   # UXMSS depth 6 key
SK_U255 = SIGN_INPUTS[4][0]                                 # UXMSS depth 255 key
assert SK_U6[64:66] == bytes([0, 6]) and SK_U255[64:66] == bytes([0, 255])

ORIG = {k: getattr(S, k) for k in ('shrincs_keygen', 'shrincs_sf_leaf_select', 'shrincs_sign',
                                   'slh_dsa_sign', 'fxmss_node')}
# Caches only: the stateless path and the FXMSS node computation are deterministic and no
# mutant below changes them, so memoising them keeps runtime down without changing output.
S.slh_dsa_sign = functools.lru_cache(maxsize=None)(ORIG['slh_dsa_sign'])
S.fxmss_node = functools.lru_cache(maxsize=None)(ORIG['fxmss_node'])
S.xmss_node = functools.lru_cache(maxsize=None)(S.xmss_node)


def crlf_csv(header, rows):
    buf = io.StringIO(newline='')
    w = csv.writer(buf)  # default dialect: \r\n terminators, as the generator's writer
    w.writerow(header)
    w.writerows(rows)
    return buf.getvalue().encode()


def keygen_csv(keygen):
    rows = []
    for label, shape, depth in KEYGEN_INPUTS:
        seed = (hashlib.sha256(label + b"1").digest() + hashlib.sha256(label + b"2").digest())[:48]
        kp = keygen(seed, bytes([shape, depth]))
        if isinstance(kp, S.Err):
            return None  # the generator raises here: the mutant cannot even produce the file
        rows.append([hexlify(x).decode() for x in (seed, bytes([shape, depth]), kp[0], kp[1])])
    return crlf_csv(['seed', 'structure', 'seckey', 'pubkey'], rows)


def sigs_csv(sign):
    rows = []
    for sk, ctr in SIGN_INPUTS:
        sig = sign(b"hello", b"", sk, ctr, None)
        if isinstance(sig, S.Err):
            return None
        pk = S.shrincs_pubkey_from_seckey(sk)
        if not S.shrincs_verify(b"hello", sig, b"", pk):
            return None  # the generator raises on a failed self-check
        rows.append([hexlify(sk).decode(), hexlify(pk).decode(), hexlify(b"hello").decode(), '', '',
                     '' if ctr is None else ctr, hexlify(sig).decode()])
    return crlf_csv(['seckey', 'pubkey', 'message', 'ctx', 'opt_rand', 'state_ctr', 'signature'], rows)


def fp(b):
    return None if b is None else hashlib.sha256(b).hexdigest()


# ---------------- structure-validation mutants (keygen) ----------------
def make_keygen(validate):
    # The mutant swaps only the structure checks. For every structure the harness actually
    # computes (the six official ones, all valid) it then defers to the unmodified reference
    # keygen; structures that only the mutant accepts are compared by validator, not computed.
    def keygen(seed, st):
        if not validate(st):
            return S.Err(S.InvalidFxmssStructure())
        assert v_ref(st), 'harness never computes a structure only the mutant accepts'
        return ORIG['shrincs_keygen'](seed, st)
    return keygen


def v_ref(st):
    s, d = st
    return s in (0, 1) and d != 0 and not (s == 1 and d > 64)

VALIDATORS = {
    'K0 reference validation': v_ref,
    'K1 accepts depth 0 (R0 behaviour)': lambda st: st[0] in (0, 1) and not (st[0] == 1 and st[1] > 64),
    'K2 BXMSS cap off by one: rejects depth 64': lambda st: st[0] in (0, 1) and st[1] != 0 and not (st[0] == 1 and st[1] >= 64),
    'K3 no BXMSS cap': lambda st: st[0] in (0, 1) and st[1] != 0,
    'K4 any nonzero shape byte means balanced': lambda st: st[1] != 0 and not (st[0] != 0 and st[1] > 64),
    'K5 depth cap 64 applied to both shapes': lambda st: st[0] in (0, 1) and 0 < st[1] <= 64,
    'K6 depth must be >= 2': lambda st: st[0] in (0, 1) and st[1] >= 2 and not (st[0] == 1 and st[1] > 64),
}
PROBES = [bytes([0, 0]), bytes([1, 0]), bytes([0, 1]), bytes([1, 1]), bytes([1, 64]), bytes([1, 65]),
          bytes([2, 5]), bytes([0xff, 5]), bytes([0, 255])]

# ---------------- leaf-selection mutants (signing) ----------------
H = S.FXMSS_HEIGHT

def ls_last_leaf_reuse(st, ctr):
    # counter == depth returns the same (1, H - depth) leaf as counter depth - 1
    shape, depth = st
    if ctr is not None and shape == 0 and ctr == depth:
        return (1, H - depth)
    return ORIG['shrincs_sf_leaf_select'](st, ctr)

def ls_last_leaf_dropped(st, ctr):
    shape, depth = st
    if ctr is not None and shape == 0 and ctr == depth:
        return None
    return ORIG['shrincs_sf_leaf_select'](st, ctr)

def ls_one_past_end(st, ctr):
    # `<=` instead of `<` on the range checks: one extra counter "selects" a leaf
    shape, depth = st
    if ctr is not None and shape == 0 and ctr == depth + 1:
        return (1, H - depth)  # wraps onto an already-used right leaf
    if ctr is not None and shape == 1 and depth < 64 and ctr == 2 ** depth:
        return (0, H - depth)  # index reduced mod 2**depth: leaf 0 again
    return ORIG['shrincs_sf_leaf_select'](st, ctr)

def ls_bxmss64_shift(st, ctr):
    # 64-bit `ctr < (1 << depth)` evaluated as `ctr < (1 << (depth % 64))` (x86 shift masking)
    shape, depth = st
    if ctr is not None and shape == 1 and depth == 64:
        return (ctr, H - depth) if ctr < 1 else None
    return ORIG['shrincs_sf_leaf_select'](st, ctr)

def ls_uxmss_off_by_one(st, ctr):
    # counter c < depth selects (1, H - c) instead of (1, H - 1 - c)  (control mutant)
    shape, depth = st
    if ctr is not None and shape == 0 and ctr < depth:
        return (1, H - ctr) if ctr > 0 else (1, H - 1)
    return ORIG['shrincs_sf_leaf_select'](st, ctr)

LEAF_MUTANTS = {
    'L1 UXMSS last counter reuses leaf of counter depth-1': ls_last_leaf_reuse,
    'L2 UXMSS last counter dropped (goes stateless)': ls_last_leaf_dropped,
    'L3 range check one past the end (UXMSS ctr=depth+1, BXMSS ctr=2^d)': ls_one_past_end,
    'L4 BXMSS-64 range check with masked shift': ls_bxmss64_shift,
    'L5 UXMSS right-leaf height off by one (control)': ls_uxmss_off_by_one,
}

# ---------------- index-width mutants (signing) ----------------
def width_ref(leaf_depth, tree_depth):
    return S.ceildiv(min(leaf_depth, 64), 8)

WIDTHS = {
    'W1 width ceil(min(leaf_depth+1,64)/8)': lambda ld, td: S.ceildiv(min(ld + 1, 64), 8),
    'W2 width 1 byte up to depth 8, else 8': lambda ld, td: 1 if ld <= 8 else 8,
    'W3 width from tree depth, not leaf depth': lambda ld, td: S.ceildiv(min(td, 64), 8),
    'W4 width ceil(leaf_depth/8) uncapped (control)': lambda ld, td: S.ceildiv(ld, 8),
}

def make_width_sign(width):
    def sign(message, ctx, sk, ctr, opt_rand):
        sig = ORIG['shrincs_sign'](message, ctx, sk, ctr, opt_rand)
        if isinstance(sig, S.Err) or sig[0] == H:
            return sig
        ld = H - sig[0]
        w0 = width_ref(ld, sk[65])
        idx = int.from_bytes(sig[17:17 + w0], 'big')
        return sig[:17] + idx.to_bytes(width(ld, sk[65]), 'big') + sig[17 + w0:]
    return sign


def leaf_select_probe(fn, st, ctr):
    try:
        return fn(st, ctr)
    except AssertionError:
        return 'assert'


def main():
    t0 = time.time()
    ref_k = keygen_csv(ORIG['shrincs_keygen'])
    ref_s = sigs_csv(ORIG['shrincs_sign'])
    print('reference keygen.csv fp', fp(ref_k), 'matches pin:', fp(ref_k) == REF_FP['keygen'], len(ref_k), 'bytes')
    print('reference signatures_valid.csv fp', fp(ref_s), 'matches pin:', fp(ref_s) == REF_FP['sigs'], len(ref_s), 'bytes')
    print(f'[{time.time()-t0:.0f}s]')
    assert fp(ref_k) == REF_FP['keygen'] and fp(ref_s) == REF_FP['sigs']

    print('\n== Structure-validation mutants (keygen.csv) ==')
    for name, v in VALIDATORS.items():
        k = keygen_csv(make_keygen(v))
        survives = fp(k) == REF_FP['keygen']
        diffs = [p.hex() for p in PROBES if v(p) != v_ref(p)]
        print(f'{name:48s} keygen.csv {"UNCHANGED (survives)" if survives else "changed/failed (caught)"}; '
              f'differs from reference on structures {diffs}')

    # Depth-1 keys: reference gives distinct, valid keys; show sizes of first stateful sig.
    seed = bytes(range(48))
    for st in (bytes([0, 1]), bytes([1, 1])):
        sk, pk = ORIG['shrincs_keygen'](seed, st)
        sigs = [ORIG['shrincs_sign'](b"m", b"", sk, c, None) for c in range(3)]
        print('depth-1 probe', st.hex(), 'sig lengths for ctr 0,1,2:', [len(x) for x in sigs],
              'verify:', [S.shrincs_verify(b"m", x, b"", pk) for x in sigs])

    print('\n== Leaf-selection mutants (signatures_valid.csv) ==')
    for name, fn in LEAF_MUTANTS.items():
        S.shrincs_sf_leaf_select = fn
        s = sigs_csv(ORIG['shrincs_sign'])
        S.shrincs_sf_leaf_select = ORIG['shrincs_sf_leaf_select']
        survives = fp(s) == REF_FP['sigs']
        probes = []
        for st, ctr in ((bytes([0, 6]), 5), (bytes([0, 6]), 6), (bytes([0, 6]), 7), (bytes([0, 1]), 1),
                        (bytes([0, 255]), 255), (bytes([1, 5]), 32), (bytes([1, 64]), 1), (bytes([1, 64]), 2**64 - 1)):
            a = leaf_select_probe(ORIG['shrincs_sf_leaf_select'], st, ctr)
            b = leaf_select_probe(fn, st, ctr)
            if a != b:
                probes.append(f'{st.hex()}@{ctr}: ref {a} mutant {b}')
        print(f'{name:66s} {"UNCHANGED (survives)" if survives else "changed/failed (caught)"}')
        for p in probes:
            print('     differs:', p)

    # L1 consequence: two counters of a UXMSS-6 key sign with one WOTS+C leaf.
    S.shrincs_sf_leaf_select = ls_last_leaf_reuse
    s5 = S.shrincs_sign(b"pay A", b"", SK_U6, 5, None)
    s6 = S.shrincs_sign(b"pay B", b"", SK_U6, 6, None)
    S.shrincs_sf_leaf_select = ORIG['shrincs_sf_leaf_select']
    pk = S.shrincs_pubkey_from_seckey(SK_U6)
    print('L1 on UXMSS-6 key: ctr5 header', s5[:1].hex(), s5[17:18].hex(), 'ctr6 header', s6[:1].hex(), s6[17:18].hex(),
          'both verify:', S.shrincs_verify(b"pay A", s5, b"", pk), S.shrincs_verify(b"pay B", s6, b"", pk))

    print('\n== Leaf-index width mutants (signatures_valid.csv) ==')
    leaf_depths_in_vectors = sorted({H - ORIG['shrincs_sf_leaf_select'](sk[64:66], c)[1]
                                     for sk, c in SIGN_INPUTS if c is not None})
    print('stateful leaf depths in the official vectors:', leaf_depths_in_vectors)
    for name, w in WIDTHS.items():
        s = sigs_csv(make_width_sign(w))
        survives = fp(s) == REF_FP['sigs']
        bad = [(td, ld) for td in (1, 5, 6, 8, 9, 16, 64, 255) for ld in range(1, td + 1)
               if w(ld, td) != width_ref(ld, td)]
        ex = bad[:4] + (['...'] if len(bad) > 4 else [])
        print(f'{name:48s} {"UNCHANGED (survives)" if survives else "changed/failed (caught)"}; '
              f'(tree_depth, leaf_depth) pairs that differ, sample: {ex} of {len(bad)}')

    # W3 consequence on a real key: UXMSS-255 counter 0 (leaf depth 1) signed with 8-byte index.
    sig = make_width_sign(WIDTHS['W3 width from tree depth, not leaf depth'])(b"hello", b"", SK_U255, 0, None)
    print('W3 UXMSS-255 ctr 0: len', len(sig), 'reference len',
          len(ORIG['shrincs_sign'](b"hello", b"", SK_U255, 0, None)),
          'verifies:', S.shrincs_verify(b"hello", sig, b"", S.shrincs_pubkey_from_seckey(SK_U255)))
    # W3 over every counter that selects a leaf of depth 1..64 in the UXMSS-255 key.
    w3 = make_width_sign(WIDTHS['W3 width from tree depth, not leaf depth'])
    pk255 = S.shrincs_pubkey_from_seckey(SK_U255)
    fails = [c for c in range(64) if not S.shrincs_verify(b"hello", w3(b"hello", b"", SK_U255, c, None), b"", pk255)]
    print('W3 UXMSS-255 counters 0..63: failing counters', f'{fails[0]}..{fails[-1]}' if fails else 'none',
          f'({len(fails)} of 64); contiguous:', fails == list(range(len(fails))))
    print(f'[{time.time()-t0:.0f}s]')


main()
