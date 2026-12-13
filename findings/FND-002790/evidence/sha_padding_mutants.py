# Evidence for FND-002790 (written for this finding; MIT).
# Run: python3 sha_padding_mutants.py <shrincs-bip checkout at 4a01ad5> <bitcoin-dev d8b7845 src/test/data/shrincs_vectors.json>
# Imports the pinned reference impl/shrincs.py and tools/gen_test_vectors.py without changing them, swaps the
# module-level sha256 (which hmac_sha256 also calls) for a pure-Python SHA-256 with one padding error, and checks
# whether the six published valid-signature rows notice. Nothing is broadcast; no network is used.
import sys, hashlib, csv, io, json, struct, collections, time

if len(sys.argv) != 3:
    sys.exit("usage: sha_padding_mutants.py <shrincs-bip checkout> <shrincs_vectors.json>")
PIN, NODE_VECTORS = sys.argv[1], sys.argv[2]
sys.path.insert(0, PIN); sys.path.insert(0, PIN + "/tools")
from impl import shrincs
import gen_test_vectors as g

# ---------- pure-Python SHA-256 (FIPS 180-4) with a pluggable padding routine ----------
K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,
     0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,
     0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,
     0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
     0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,
     0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,
     0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]
H0 = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]
M32 = 0xffffffff
def rotr(x, n): return ((x >> n) | (x << (32 - n))) & M32

def compress(h, block):
    w = list(struct.unpack(">16I", block))
    for i in range(16, 64):
        s0 = rotr(w[i-15], 7) ^ rotr(w[i-15], 18) ^ (w[i-15] >> 3)
        s1 = rotr(w[i-2], 17) ^ rotr(w[i-2], 19) ^ (w[i-2] >> 10)
        w.append((w[i-16] + s0 + w[i-7] + s1) & M32)
    a, b, c, d, e, f, gg, hh = h
    for i in range(64):
        t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & gg)) + K[i] + w[i]) & M32
        t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) & M32
        hh, gg, f, e, d, c, b, a = gg, f, e, (d + t1) & M32, c, b, a, (t1 + t2) & M32
    return [(x + y) & M32 for x, y in zip(h, [a, b, c, d, e, f, gg, hh])]

def pad_correct(m):
    k = (55 - len(m)) % 64
    return m + b"\x80" + b"\x00" * k + struct.pack(">Q", 8 * len(m))

def pad_spill_dropped(m):
    # Error A: when the 0x80 byte and 8-byte length do not fit after the data (len mod 64 in 56..63), the length
    # is written over the last 8 bytes of the same block instead of starting a new block.
    r = len(m) % 64
    if 56 <= r <= 63:
        blk = m + b"\x80" + b"\x00" * (63 - r)
        return blk[:-8] + struct.pack(">Q", 8 * len(m))
    return pad_correct(m)

def pad_off_by_one_55(m):
    # Error B: the "does the length fit?" test uses < 55 instead of <= 55, so at len mod 64 == 55 (exact fit)
    # a whole extra zero block is added.
    r = len(m) % 64
    if r == 55:
        return m + b"\x80" + b"\x00" * 64 + struct.pack(">Q", 8 * len(m))
    return pad_correct(m)

def pad_skip_on_full_block(m):
    # Error C: a streaming finaliser that only pads when bytes are left in its buffer, so an input whose length is
    # a non-zero multiple of 64 gets no padding block at all.
    if len(m) > 0 and len(m) % 64 == 0:
        return m
    return pad_correct(m)

def pad_empty_wrong(m):
    # Error D: the empty input is special-cased wrongly (no blocks hashed; output is the initial state).
    if len(m) == 0:
        return b""
    return pad_correct(m)

def make_sha(padfn):
    def sha(m):
        m = bytes(m); p = padfn(m); h = list(H0)
        for i in range(0, len(p), 64):
            h = compress(h, p[i:i+64])
        return struct.pack(">8I", *h)
    return sha

MUTANTS = {
    "A spill block dropped (len%64 in 56..63)": (pad_spill_dropped, set(range(56, 64))),
    "B off-by-one at len%64 == 55": (pad_off_by_one_55, {55}),
    "C no padding at non-zero multiple of 64": (pad_skip_on_full_block, {0}),
    "D empty input mishandled": (pad_empty_wrong, None),
}
correct_py = make_sha(pad_correct)

out = []
def say(*a):
    s = " ".join(str(x) for x in a); print(s); out.append(s)

t0 = time.time()
# ---------- 0. self-test of the pure-Python SHA-256 and of each mutant ----------
for L in range(0, 700):
    m = bytes((i * 7 + L) & 0xff for i in range(L))
    assert correct_py(m) == hashlib.sha256(m).digest()
say("0. pure-Python SHA-256 equals hashlib for every length 0..699")
for name, (pf, bad) in MUTANTS.items():
    sha = make_sha(pf); differs = []
    for L in range(0, 700):
        m = bytes((i * 5 + 1) & 0xff for i in range(L))
        if sha(m) != hashlib.sha256(m).digest(): differs.append(L)
    say("   mutant", name, "differs from SHA-256 at lengths:", differs[:12], "... total", len(differs), "of 700")

# ---------- 1. the six rows: regenerate with real SHA-256 and record the hashed input lengths ----------
real = shrincs.sha256
rows = []; lens = collections.Counter(); rec = [None]
def counting(m):
    if rec[0] is not None: rec[0][len(m)] += 1
    return real(m)
shrincs.sha256 = counting
sigs = []
for inp in g.SIGNATURES_VALID_TEST_VEC_INPUTS:
    rec[0] = lens
    sig = shrincs.shrincs_sign(inp.message, inp.ctx, inp.seckey, inp.state_ctr, inp.opt_rand)
    pk = shrincs.shrincs_pubkey_from_seckey(inp.seckey)
    assert shrincs.shrincs_verify(inp.message, sig, inp.ctx, pk)
    rec[0] = None
    sigs.append((inp, pk, sig))
    rows.append([inp.seckey.hex(), pk.hex(), inp.message.hex(), inp.ctx.hex(), '',
                 '' if inp.state_ctr is None else inp.state_ctr, sig.hex()])
shrincs.sha256 = real
def fingerprint(rs):
    b = io.StringIO(newline=''); w = csv.writer(b)
    w.writerow(['seckey', 'pubkey', 'message', 'ctx', 'opt_rand', 'state_ctr', 'signature']); w.writerows(rs)
    return hashlib.sha256(b.getvalue().encode()).hexdigest()
fp_ref = fingerprint(rows)
say("1. regenerated rows fingerprint", fp_ref, "pinned", open(PIN + "/vectors/signatures_valid.csv.fp").read().strip())
say("   messages:", sorted({i.message for i, _, _ in sigs}), "contexts:", sorted({i.ctx for i, _, _ in sigs}))
say("   SHA-256 input lengths reached while signing and verifying all six rows:", sorted(lens))
say("   their lengths mod 64:", sorted({l % 64 for l in lens}), "; any in 55..63:", any(l % 64 >= 55 for l in lens),
    "; any multiple of 64:", any(l % 64 == 0 for l in lens), "; empty input:", 0 in lens)

# The signer check uses the hybrid below: hashlib except at the lengths where the mutant's padding differs.
# Fast hybrid: hashlib except at the lengths where the mutant's padding differs (step 0 shows it equals SHA-256
# everywhere else), where the pure-Python mutant is used.
def hybrid(pf, bad):
    slow = make_sha(pf)
    def sha(m):
        L = len(m)
        if (bad is None and L == 0) or (bad is not None and L % 64 in bad): return slow(m)
        return real(m)
    return sha
# ---------- 2. each mutant as verifier (full pure-Python SHA-256) and as signer (hybrid) on the six rows ----------
for name, (pf, bad) in MUTANTS.items():
    shrincs.sha256 = make_sha(pf)   # verifier: full pure-Python mutant SHA-256
    ver_ok = all(shrincs.shrincs_verify(i.message, s, i.ctx, pk) for i, pk, s in sigs)
    shrincs.sha256 = hybrid(pf, bad)  # signer: hybrid (pure-Python signing of the stateless row is too slow)
    mrows = []
    for i, pk, s in sigs:
        ms = shrincs.shrincs_sign(i.message, i.ctx, i.seckey, i.state_ctr, i.opt_rand)
        mrows.append([i.seckey.hex(), shrincs.shrincs_pubkey_from_seckey(i.seckey).hex(), i.message.hex(), i.ctx.hex(),
                      '', '' if i.state_ctr is None else i.state_ctr, ms.hex()])
    shrincs.sha256 = real
    say("2. mutant", name, ": verifier accepts all six rows:", ver_ok,
        "; signer reproduces the file byte for byte:", fingerprint(mrows) == fp_ref)

# ---------- 3. other message lengths: where each mutant goes wrong ----------
inp0 = g.SIGNATURES_VALID_TEST_VEC_INPUTS[0]     # UXMSS depth 6 key from row 1
sk = inp0.seckey; pk0 = shrincs.shrincs_pubkey_from_seckey(sk)
say("3a. stateful path, UXMSS-6 key of row 1, counter 0, empty ctx, messages of 0..191 bytes")
ref_sigs = {L: shrincs.shrincs_sign(bytes([0x61]) * L, b"", sk, 0, None) for L in range(192)}
for name, (pf, bad) in MUTANTS.items():
    shrincs.sha256 = hybrid(pf, bad)
    rej = [L for L in range(192) if not shrincs.shrincs_verify(bytes([0x61]) * L, ref_sigs[L], b"", pk0)]
    diff = [L for L in range(192) if shrincs.shrincs_sign(bytes([0x61]) * L, b"", sk, 0, None) != ref_sigs[L]]
    shrincs.sha256 = real
    say("    mutant", name, ": verifier rejects valid signatures at message lengths", rej,
        "; signer output differs at", diff)
# a mutant signer's bytes at a differing length: does the correct verifier accept them?
shrincs.sha256 = hybrid(pad_spill_dropped, set(range(56, 64)))
s_m = shrincs.shrincs_sign(b"a" * 45, b"", sk, 0, None)
shrincs.sha256 = real
say("    mutant A signer, 45-byte message: correct verifier accepts its signature:", shrincs.shrincs_verify(b"a" * 45, s_m, b"", pk0))

say("3b. stateless path, same key, empty ctx")
for L in (0, 5, 32) + tuple(range(52, 64)) + (86,):
    s = shrincs.shrincs_sign(b"b" * L, b"", sk, None, None)
    res = []
    for name, (pf, bad) in MUTANTS.items():
        shrincs.sha256 = hybrid(pf, bad)
        res.append(name.split()[0] + ("=accept" if shrincs.shrincs_verify(b"b" * L, s, b"", pk0) else "=REJECT"))
        shrincs.sha256 = real
    say("    message", L, "bytes:", " ".join(res))

# ---------- 4. lengths of the four message hashes' inner inputs ----------
def inner(m, c):
    s = m + c
    return {"H_msg_sf": 75 + s, "PRF_msg_sf": 107 + s, "H_msg_sl": 66 + s, "PRF_msg_sl": 98 + s}
say("4. inner input length mod 64 of the four message hashes (message m bytes, context c bytes):")
for m, c, why in [(5, 0, "published rows"), (32, 0, "P2MR 32-byte message, empty context"), (0, 0, "empty message")]:
    say("   m=%d c=%d (%s):" % (m, c, why), {k: v % 64 for k, v in inner(m, c).items()})
nv = json.load(open(NODE_VECTORS))
pairs = collections.Counter((len(v["msg"]) // 2, len(v["ctx"]) // 2) for v in nv)
hit = {p: [k for k, v in inner(*p).items() if v % 64 >= 55 or v % 64 == 0] for p in pairs}
say("   node shrincs_vectors.json (message, context) lengths:", dict(pairs), "; inputs at 55..63 or 0 mod 64:", hit)
say("runtime %.1f s, python %s" % (time.time() - t0, sys.version.split()[0]))
