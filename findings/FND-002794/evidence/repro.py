# Written for this finding (MIT). Own reimplementation; no upstream code copied.
# Run: python3 -I repro.py  (output saved in repro.out)
# Reimplementation (own code) of the duplicate-key logic in rust-miniscript-dev
# src/descriptor/mux.rs (MuxLeaf::multi, MuxKey::to_bytes, MuxLeaf::encode,
# MuxLeaf::parse_script) at 5365f5e1, plus a minimal BIP 340 signer/verifier.
import hashlib

p = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
     0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)

def add(P, Q):
    if P is None: return Q
    if Q is None: return P
    if P[0] == Q[0] and (P[1] + Q[1]) % p == 0: return None
    if P == Q: l = 3 * P[0] * P[0] * pow(2 * P[1], p - 2, p) % p
    else: l = (Q[1] - P[1]) * pow(Q[0] - P[0], p - 2, p) % p
    x = (l * l - P[0] - Q[0]) % p
    return (x, (l * (P[0] - x) - P[1]) % p)

def mul(P, k):
    R = None
    while k:
        if k & 1: R = add(R, P)
        P = add(P, P); k >>= 1
    return R

def th(tag, m):
    t = hashlib.sha256(tag.encode()).digest()
    return hashlib.sha256(t + t + m).digest()

def lift_x(x):
    y = pow((x ** 3 + 7) % p, (p + 1) // 4, p)
    if (y * y) % p != (x ** 3 + 7) % p: return None
    return (x, y if y % 2 == 0 else p - y)

def sign(d0, m):
    P = mul(G, d0); d = d0 if P[1] % 2 == 0 else n - d0
    k0 = int.from_bytes(th("BIP0340/nonce", d.to_bytes(32, 'big') + P[0].to_bytes(32, 'big') + m), 'big') % n
    R = mul(G, k0); k = k0 if R[1] % 2 == 0 else n - k0
    e = int.from_bytes(th("BIP0340/challenge", R[0].to_bytes(32, 'big') + P[0].to_bytes(32, 'big') + m), 'big') % n
    return R[0].to_bytes(32, 'big') + ((k + e * d) % n).to_bytes(32, 'big')

def verify(xonly, m, sig):
    P = lift_x(int.from_bytes(xonly, 'big'))
    r = int.from_bytes(sig[:32], 'big'); s = int.from_bytes(sig[32:], 'big')
    e = int.from_bytes(th("BIP0340/challenge", sig[:32] + xonly + m), 'big') % n
    R = add(mul(G, s), mul(P, n - e))
    return R is not None and R[1] % 2 == 0 and R[0] == r

# --- descriptor key expressions, modelled on DescriptorPublicKey::from_str (key.rs L416-474):
# a 64-hex key becomes SinglePubKey::XOnly, a 66/130-hex key becomes SinglePubKey::FullKey;
# the optional [fingerprint/path] origin is kept. Eq/Ord are derived over all fields.
d = 0x1d2c3b4a59687766554433221100ffeeddccbbaa99887766554433221100abcd
P = mul(G, d)
X = P[0].to_bytes(32, 'big')
par = b'\x02' if P[1] % 2 == 0 else b'\x03'
comp = par + X
other = (b'\x03' if par == b'\x02' else b'\x02') + X   # not a valid point for d, but same x
uncomp = b'\x04' + X + P[1].to_bytes(32, 'big')

def parse_key(s):
    origin = None
    if s.startswith('['):
        origin, s = s[1:].split(']', 1)
    if len(s) == 64: return ('Single', origin, 'XOnly', bytes.fromhex(s))
    if len(s) in (66, 130) and s[:2] in ('02', '03', '04'): return ('Single', origin, 'FullKey', bytes.fromhex(s))
    raise ValueError(s)

def to_x_only(k):
    b = k[3]
    return b if len(b) == 32 else b[1:33]

def multi(k, keys):   # MuxLeaf::multi, mux.rs L263-277: compares the key values themselves
    if k == 0 or k > len(keys) or len(keys) > 999: raise ValueError('threshold')
    for i, key in enumerate(keys):
        if key in keys[:i]: raise ValueError('duplicate key in multi_mux')
    return (k, keys)

def encode(leaf):    # MuxLeaf::encode, mux.rs L365-379 (k <= 16 only here)
    k, keys = leaf
    out = b''
    for i, key in enumerate(keys):
        push = b'\x02' + to_x_only(key)            # MuxKey::to_bytes, L205-213
        out += bytes([len(push)]) + push + (b'\xac' if i == 0 else b'\xba')
    return out + bytes([0x50 + k]) + b'\x9c'

def parse_script(script):  # MuxLeaf::parse_script for flag 0x02 keys, ending in multi() (L479)
    keys, i = [], 0
    while script[i] == 33:
        keys.append(('XOnlyPublicKey', script[i + 2:i + 34])); i += 35
    k = script[i] - 0x50
    try:
        return multi(k, keys)
    except ValueError as e:
        return 'None (' + str(e) + ')'

cases = {
  'x-only + compressed': [X.hex(), comp.hex()],
  'x-only + other-parity compressed': [X.hex(), other.hex()],
  'x-only + uncompressed': [X.hex(), uncomp.hex()],
  'two origins, same x-only': ['[deadbeef/0]' + X.hex(), '[cafebabe/1]' + X.hex()],
  'same string twice (control)': [X.hex(), X.hex()],
}
msg = hashlib.sha256(b'stand-in for the 0xc2 signature message of one input').digest()
sig = sign(d, msg)
print('x-only key X =', X.hex())
for name, ks in cases.items():
    keys = [parse_key(s) for s in ks]
    try:
        leaf = multi(2, keys)
    except ValueError as e:
        print(f'{name}: multi(2, ...) rejects: {e}'); continue
    script = encode(leaf)
    print(f'{name}: multi(2, ...) accepts; script = {script.hex()}')
    print('   pushed keys equal:', script[1:34] == script[36:69])
    print('   parse_script on the encoded leaf ->', parse_script(script))
    ok = [verify(to_x_only(k), msg, sig) for k in keys]
    print('   one BIP 340 signature verifies for key 1 and key 2:', ok, '-> CHECKSIG+CHECKSIGADD count =', sum(ok), '== k (2):', sum(ok) == 2)
