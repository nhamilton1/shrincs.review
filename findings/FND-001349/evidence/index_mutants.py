# TASK-003098 scratch: which leaf-index decoding bugs escape the six R1 signature vectors?
# Imports the pinned reference (PIN-R1-bip-impl, 4a01ad5) read-only; writes nothing into it.
# Usage: python3 -I index_mutants.py <path-to-shrincs-bip-checkout> <outdir>
import sys, os, csv, hashlib, time, random
from binascii import hexlify

bip = sys.argv[1]
outdir = sys.argv[2]
sys.path.insert(0, bip)
sys.path.insert(0, os.path.join(bip, 'tools'))
from impl import shrincs as S
import gen_test_vectors as G

t0 = time.time()
def log(*a):
    print(f'[{time.time()-t0:7.1f}s]', *a, flush=True)

# ---- 1. Regenerate the six official rows in memory and check the published fingerprint.
rows = []
for inp in G.SIGNATURES_VALID_TEST_VEC_INPUTS:
    sig = S.shrincs_sign(inp.message, inp.ctx, inp.seckey, inp.state_ctr, inp.opt_rand)
    pk = S.shrincs_pubkey_from_seckey(inp.seckey)
    rows.append([hexlify(inp.seckey).decode(), hexlify(pk).decode(), hexlify(inp.message).decode(),
                 hexlify(inp.ctx).decode(), '' if inp.opt_rand is None else hexlify(inp.opt_rand).decode(),
                 '' if inp.state_ctr is None else inp.state_ctr, hexlify(sig).decode()])
csv_path = os.path.join(outdir, 'signatures_valid.csv')
with open(csv_path, 'w', encoding='utf-8', newline='') as fh:
    w = csv.writer(fh)
    w.writerow(['seckey', 'pubkey', 'message', 'ctx', 'opt_rand', 'state_ctr', 'signature'])
    w.writerows(rows)
fp = hashlib.sha256(open(csv_path, 'rb').read()).hexdigest()
expected_fp = open(os.path.join(bip, 'vectors', 'signatures_valid.csv.fp')).read().strip()
log('regenerated CSV sha256', fp, 'matches published .fp:', fp == expected_fp)

official = []  # (label, message, ctx, sig, pk)
for inp, r in zip(G.SIGNATURES_VALID_TEST_VEC_INPUTS, rows):
    sig = bytes.fromhex(r[6]); pk = bytes.fromhex(r[1])
    ind = sig[0]
    if ind == S.FXMSS_HEIGHT:
        label = 'stateless'
    else:
        d = S.FXMSS_HEIGHT - ind
        w_ = S.ceildiv(min(d, 64), 8)
        idx = int.from_bytes(sig[17:17+w_], 'big')
        label = f'ctr={inp.state_ctr} depth={d} width={w_} index={idx}'
    official.append((label, inp.message, inp.ctx, sig, pk))
    log('official row:', label, 'len', len(sig))

# ---- 2. Extra stateful signatures at widths 2..8 and indexes with high bytes set.
extra = []
def synth(depth, index, seed_tag):
    """Valid stateful signature at (depth, index) under a synthesised public key.
    The WOTS+C leaf key does not depend on the message, so: leaf node -> fold with random
    siblings -> sf_root -> H_msg_sf -> WOTS+C sign. The verifier only checks root equality."""
    rnd = random.Random(seed_tag)
    sk_seed = bytes(rnd.getrandbits(8) for _ in range(16))
    sk_prf = bytes(rnd.getrandbits(8) for _ in range(16))
    pk_seed = bytes(rnd.getrandbits(8) for _ in range(16))
    sl_root = bytes(rnd.getrandbits(8) for _ in range(16))
    height = S.FXMSS_HEIGHT - depth
    shape, tdepth = S.FXMSS_SHAPE_BALANCED, min(depth, 64)
    node = S.wots_c_pubkey_gen(sk_seed, pk_seed, height, index, shape, tdepth)
    sibs = [bytes(rnd.getrandbits(8) for _ in range(16)) for _ in range(depth)]
    for level in range(depth):
        anc = index >> level
        parent = S.FxmssTree(height + level + 1, anc >> 1)
        node = S.H(pk_seed, parent, node + sibs[level]) if anc % 2 == 0 else S.H(pk_seed, parent, sibs[level] + node)
    sf_root = node
    msg, ctx = b'hello', b''
    bound = bytes([0, len(ctx)]) + ctx + sl_root + msg
    R = S.PRF_msg_sf(sk_prf, pk_seed, height, index, bound)
    dig = S.H_msg_sf(R, pk_seed, sf_root, height, index, bound)
    wsig = S.wots_c_sign(dig, sk_seed, pk_seed, height, index, shape, tdepth)
    w_ = S.ceildiv(min(depth, 64), 8)
    sig = bytes([height]) + R + index.to_bytes(w_, 'big') + wsig + b''.join(sibs)
    pk = pk_seed + sl_root + sf_root
    assert S.shrincs_verify(msg, sig, ctx, pk), (depth, index)
    return (f'synth depth={depth} width={w_} index={index:#x}', msg, ctx, sig, pk)

# a) Real reference signatures: UXMSS depth 64 key, counters giving leaf depths 8,9,16,17,...,57 (index 1).
seed = hashlib.sha256(b'task-003098-uxmss1').digest() + hashlib.sha256(b'task-003098-uxmss2').digest()[:16]
sk, pkx = S.shrincs_keygen(seed, bytes([S.FXMSS_SHAPE_UNBALANCED, 64]))
log('UXMSS-64 keygen done')
for d in [8, 9, 16, 17, 24, 25, 32, 33, 40, 41, 48, 49, 56, 57]:
    sig = S.shrincs_sign(b'hello', b'', sk, d - 1, None)
    assert S.shrincs_verify(b'hello', sig, b'', pkx)
    w_ = S.ceildiv(min(d, 64), 8)
    extra.append((f'ref UXMSS-64 ctr={d-1} depth={d} width={w_} index=1', b'hello', b'', sig, pkx))
log('UXMSS-64 signatures done')

# b) Real reference signature: BXMSS depth 10, counter 1000 (index 0x03e8, width 2).
seed = hashlib.sha256(b'task-003098-bxmss1').digest() + hashlib.sha256(b'task-003098-bxmss2').digest()[:16]
skb, pkb = S.shrincs_keygen(seed, bytes([S.FXMSS_SHAPE_BALANCED, 10]))
log('BXMSS-10 keygen done')
sig = S.shrincs_sign(b'hello', b'', skb, 1000, None)
assert S.shrincs_verify(b'hello', sig, b'', pkb)
extra.append(('ref BXMSS-10 ctr=1000 depth=10 width=2 index=0x3e8', b'hello', b'', sig, pkb))
log('BXMSS-10 signature done')

# c) Synthesised verifier-only signatures with every index byte non-zero, widths 2..8.
for d in [9, 16, 17, 24, 25, 32, 33, 40, 48, 56, 63, 64]:
    idx = int.from_bytes(bytes(range(0xA1, 0xA1 + 8)), 'big') & ((1 << min(d, 64)) - 1)
    idx |= 1 << (min(d, 64) - 1)  # top bit set so the full width is used
    extra.append(synth(d, idx, f'synth-{d}'))
log('synthetic signatures done')

# ---- 3. Verifier with a pluggable leaf-index decoder; everything else is the reference.
def verify_with(decode, message, sig, ctx, pk):
    ind = sig[0]
    if ind == S.FXMSS_HEIGHT:
        return S.shrincs_verify(message, sig, ctx, pk)  # stateless path untouched by mutants
    if not S.SHRINCS_SF_SIGNATURE_SIZE_MIN <= len(sig) <= S.SHRINCS_SF_SIGNATURE_SIZE_MAX:
        return False
    pk_seed, sl_root, sf_root = pk[0:16], pk[16:32], pk[32:48]
    R = sig[1:17]
    h = ind; d = S.FXMSS_HEIGHT - h
    res = decode(d, sig[17:])
    if res is None:
        return False
    width, idx = res
    if not 0 <= idx < 2**64:
        return False
    if d < 64 and idx >= 2**d:
        return False
    fx = sig[17 + width:]
    if len(fx) != 2 + S.WOTS_C_CHAINS_SIZE + d * 16:
        return False
    bound = bytes([0, len(ctx)]) + ctx + sl_root + message
    dig = S.H_msg_sf(R, pk_seed, sf_root, h, idx, bound)
    root = S.fxmss_pubkey_from_sig(idx, h, fx, dig, pk_seed)
    return root is not None and root == sf_root

def ref_w(d):
    return S.ceildiv(min(d, 64), 8)
be = lambda b: int.from_bytes(b, 'big')
le = lambda b: int.from_bytes(b, 'little')

MUTANTS = {
  'M0 reference: width ceil(min(d,64)/8), big-endian': lambda d, t: (ref_w(d), be(t[:ref_w(d)])),
  'M1 width hard-coded: 1 byte if d<=8 else 8 bytes': lambda d, t: ((1 if d <= 8 else 8), be(t[:(1 if d <= 8 else 8)])),
  'M2 width floor(min(d,64)/8)+1, capped at 8': lambda d, t: (min(min(d, 64)//8 + 1, 8), be(t[:min(min(d, 64)//8 + 1, 8)])),
  'M3 width switch with only 1, 2 and 8 bytes (d<=8:1, d<=16:2, else 8)': lambda d, t: ((1 if d <= 8 else 2 if d <= 16 else 8), be(t[:(1 if d <= 8 else 2 if d <= 16 else 8)])),
  'M4 width ceil(d/8) without min(d,64)': lambda d, t: (S.ceildiv(d, 8), be(t[:S.ceildiv(d, 8)])),
  'M5 width floor(min(d,64)/8)': lambda d, t: (min(d, 64)//8, be(t[:min(d, 64)//8])),
  'M6 little-endian at every width': lambda d, t: (ref_w(d), le(t[:ref_w(d)])),
  'M7 little-endian only at widths 2..7': lambda d, t: (ref_w(d), le(t[:ref_w(d)]) if 2 <= ref_w(d) <= 7 else be(t[:ref_w(d)])),
  'M8 index masked to its last byte (& 0xff)': lambda d, t: (ref_w(d), be(t[:ref_w(d)]) & 0xff),
  'M9 index read from first byte only': lambda d, t: (ref_w(d), t[0]),
  'M10 index truncated to 32 bits (& 0xffffffff)': lambda d, t: (ref_w(d), be(t[:ref_w(d)]) & 0xffffffff),
  'M11 index truncated to 16 bits (& 0xffff)': lambda d, t: (ref_w(d), be(t[:ref_w(d)]) & 0xffff),
  'M12 index masked to depth bits (& (2^min(d,64)-1))': lambda d, t: (ref_w(d), be(t[:ref_w(d)]) & ((1 << min(d, 64)) - 1)),
  'M13 width 8 for every depth >= 2': lambda d, t: ((1 if d < 2 else 8), be(t[:(1 if d < 2 else 8)])),
}

def show(label, results):
    return ' '.join('P' if r else 'F' for r in results)

print()
print('Legend: P = accepted (valid signature passes), F = rejected')
print('Official rows (order):', [o[0] for o in official])
print('Extra rows (order):')
for e in extra:
    print('   ', e[0], 'len', len(e[3]))
print()
summary = []
for name, dec in MUTANTS.items():
    o = [verify_with(dec, m, s, c, p) for (_, m, c, s, p) in official]
    x = [verify_with(dec, m, s, c, p) for (_, m, c, s, p) in extra]
    escapes = all(o)
    rejected_extra = [extra[i][0] for i, r in enumerate(x) if not r]
    summary.append((name, escapes, len(rejected_extra)))
    print(f'{name}')
    print(f'   official 6 rows: {show(name, o)}  -> {"PASSES ALL SIX (escapes)" if escapes else "caught"}')
    print(f'   extra {len(x)} rows: {show(name, x)}  rejected {len(rejected_extra)}')
    for r in rejected_extra:
        print('      rejects:', r)
print()
print('SUMMARY  (mutant | passes all 6 official rows | extra valid rows rejected)')
for n, e, k in summary:
    print(f'  {n:55s} | {str(e):5s} | {k}/{len(extra)}')
log('done')
