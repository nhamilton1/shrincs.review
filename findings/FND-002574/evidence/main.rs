// Own reproduction: builds the proprietary keys that rust-miniscript-dev's
// psbt_leaf_script_key (subtype 0x00, key = control block) and MrKey::psbt_sig_key
// (subtype 0x01, key = key bytes || leaf hash) would produce, then round-trips a PSBT.
use bitcoin::psbt::{raw::ProprietaryKey, Psbt};
use bitcoin::{absolute, transaction, OutPoint, Transaction, TxIn};

fn psbt_with(keys: &[(u8, Vec<u8>)]) -> Psbt {
    let tx = Transaction { version: transaction::Version::TWO, lock_time: absolute::LockTime::ZERO,
        input: vec![TxIn { previous_output: OutPoint::null(), ..Default::default() }], output: vec![] };
    let mut p = Psbt::from_unsigned_tx(tx).unwrap();
    for (sub, k) in keys {
        p.inputs[0].proprietary.insert(ProprietaryKey { prefix: b"p2mr".to_vec(), subtype: *sub, key: k.clone() }, vec![0x51]);
    }
    p
}
fn cb(depth: usize) -> Vec<u8> { let mut v = vec![0xc3u8]; v.extend(std::iter::repeat(0xab).take(32 * depth)); v }

fn main() {
    for depth in [1usize, 30, 31, 32, 33, 64, 128] {
        let p = psbt_with(&[(0x00, cb(depth))]);
        let bytes = p.serialize();
        let r = Psbt::deserialize(&bytes);
        println!("leaf-script key depth={:3} cb_len={:4} serialize_ok=true deserialize={}", depth, 1 + 32 * depth,
            match &r { Ok(q) => format!("ok equal={}", *q == p), Err(e) => format!("ERR {:?}", e) });
    }
    // Subtype separation: identical key data under 0x00 and 0x01 stays two entries.
    let same = cb(1);
    let p = psbt_with(&[(0x00, same.clone()), (0x01, same.clone()), (0x02, same.clone())]);
    let q = Psbt::deserialize(&p.serialize()).unwrap();
    println!("same key data under subtypes 0x00,0x01,0x02 -> {} distinct entries after round trip", q.inputs[0].proprietary.len());
    for (k, _) in &q.inputs[0].proprietary { println!("  prefix={:?} subtype={:#04x} keylen={}", String::from_utf8_lossy(&k.prefix), k.subtype, k.key.len()); }
    // Largest signature key: HybridSecp256k1 1+48+66+32 = 147 bytes + 32 leaf hash = 179.
    let p = psbt_with(&[(0x01, vec![7u8; 179])]);
    println!("sig key 179 bytes round trip ok={}", Psbt::deserialize(&p.serialize()).is_ok());
}
