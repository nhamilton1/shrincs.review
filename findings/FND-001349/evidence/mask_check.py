# TASK-003098 scratch: a masking verifier (M12) accepts a non-canonical index the reference rejects.
import sys, csv, os
bip = sys.argv[1]; sys.path.insert(0, bip)
from impl import shrincs as S
rows = list(csv.DictReader(open(sys.argv[2])))
for i in (0, 2):
    r = rows[i]
    sig = bytearray(bytes.fromhex(r['signature'])); pk = bytes.fromhex(r['pubkey']); msg = bytes.fromhex(r['message'])
    d = S.FXMSS_HEIGHT - sig[0]
    sig[17] |= 0x80  # set a spare high bit of the 1-byte index
    bad = bytes(sig)
    ref = S.shrincs_verify(msg, bad, b'', pk)
    # M12: decode, mask to depth bits, then run the reference stateful path with the masked index.
    idx = sig[17] & ((1 << d) - 1)
    bound = bytes([0, 0]) + pk[16:32] + msg
    dig = S.H_msg_sf(bad[1:17], pk[0:16], pk[32:48], sig[0], idx, bound)
    root = S.fxmss_pubkey_from_sig(idx, sig[0], bad[18:], dig, pk[0:16])
    print(f'row {i+1} depth={d} index byte -> {sig[17]:#04x}: reference accepts={ref}  M12 accepts={root == pk[32:48]}')
