#!/usr/bin/env python3
"""Reimplementation (written for this review, stdlib only) of the coin selection logic in
shrincsnet/bdk-dev 88a2202a src/wallet/coin_selection.rs: select_sorted_utxos (L326-370),
OutputGroup::new (L382-402), BranchAndBoundCoinSelection::coin_select (L446-555) and bnb
(L561-678), SingleRandomDraw (L685-708) and LargestFirstCoinSelection (L237-259), with the
rust-bitcoin rounding FeeRate * Weight = ceil(sat_per_kwu * wu / 1000).

Input weight per UTXO = TxIn::default().segwit_weight() (41*4 + 1 = 165 WU) + satisfaction weight.
Satisfaction weights for the pqc_and_ecc descriptor (pk_mr(shrincs) + pk_mr(p521)):
  default, no options          5867 WU (stateless SHRINCS leaf, GRV-000629)
  shrincs_signature_size(549)   638 WU (first stateful signature, GRV-000629; a lower bound)
  p2mr_ecc_spend                 237 WU
No upstream code is run or copied; this only follows the logic described in the finding.
"""
import random
import sys

TXIN_BASE_WU = 165


def fee(rate_kwu, wu):
    return (rate_kwu * wu + 999) // 1000


def input_fee(rate_kwu, sat_w):
    return fee(rate_kwu, TXIN_BASE_WU + sat_w)


def select_sorted(utxos, rate, target, sat_w):
    """utxos: list of (must_use, value). Returns (selected values, fee_amount) or None (InsufficientFunds)."""
    sel_amt, tot_w, sel = 0, 0, []
    for must, v in utxos:
        if must or sel_amt < target + fee(rate, tot_w):
            tot_w += TXIN_BASE_WU + sat_w
            sel_amt += v
            sel.append(v)
        else:
            break  # Iterator::scan stops at the first None
    fee_amount = fee(rate, tot_w)
    if sel_amt < target + fee_amount:
        return None
    return sel, fee_amount


def srd(optional, rate, target, sat_w, rng):
    opt = list(optional)
    # shuffle_slice (utils.rs L62-72)
    i = len(opt) - 1
    while i > 0:
        j = rng.getrandbits(32) % (i + 1)
        opt[i], opt[j] = opt[j], opt[i]
        i -= 1
    return select_sorted([(False, v) for v in opt], rate, target, sat_w)


def largest_first(optional, rate, target, sat_w):
    opt = sorted(optional, reverse=True)
    return select_sorted([(False, v) for v in opt], rate, target, sat_w)


def bnb(optional, rate, target, sat_w, size_of_change=31):
    """Returns 'precheck-fail', 'no-match' or a selection. Positive-effective-value filter as L464-468."""
    ev = [v - input_fee(rate, sat_w) for v in optional]
    ogs = sorted([e for e in ev if e > 0], reverse=True)
    if sum(ogs) < target:
        return "precheck-fail"
    coc = fee(rate, size_of_change * 4)
    curr, avail = 0, sum(ogs)
    cur_sel, best, best_val = [], None, None
    for _ in range(100_000):
        back = False
        if curr + avail < target or curr > target + coc:
            back = True
        elif curr >= target:
            back = True
            if best_val is None or curr < best_val:
                best, best_val = list(cur_sel), curr
            if curr == target:
                break
        if back:
            while cur_sel and cur_sel[-1] is False:
                cur_sel.pop()
                avail += ogs[len(cur_sel)]
            if not cur_sel:
                break
            cur_sel[-1] = False
            curr -= ogs[len(cur_sel) - 1]
        else:
            u = ogs[len(cur_sel)]
            avail -= u
            cur_sel.append(True)
            curr += u
    return "no-match" if best is None else best


def default_algo(optional, rate, target, sat_w, rng):
    r = bnb(optional, rate, target, sat_w)
    if r == "precheck-fail":
        return "bnb-insufficient", None
    if r == "no-match":
        return "srd", srd(optional, rate, target, sat_w, rng)
    return "bnb", r


def run(name, optional, send, rate_svb, sat_w, trials=100_000, seed=1):
    rate = rate_svb * 250  # sat/vB -> sat/kwu
    # target_amount = outgoing + fee_rate * tx.weight() (mod.rs L1316), where tx has no inputs and only the
    # recipient output: version 4 + input count 1 + output count 1 + one 43-byte P2MR output + locktime 4
    # = 53 B = 212 WU (no witness, so no segwit marker). The change output is priced later by decide_change.
    header_fee = fee(rate, (4 + 1 + 1 + 43 + 4) * 4)
    target = send + header_fee
    inf = input_fee(rate, sat_w)
    print(f"== {name}")
    print(f"   fee rate {rate_svb} sat/vB, satisfaction weight {sat_w} WU, input weight {TXIN_BASE_WU + sat_w} WU,"
          f" fee per input {inf} sat; UTXOs {sorted(optional, reverse=True)}; send {send}; target_amount {target}")
    neg = [v for v in optional if v - inf <= 0]
    print(f"   UTXOs with effective value <= 0: {len(neg)} (values {sorted(set(neg))})")
    print(f"   BnB result: {bnb(optional, rate, target, sat_w) if not isinstance(bnb(optional, rate, target, sat_w), list) else 'exact match'}")
    lf = largest_first(optional, rate, target, sat_w)
    print(f"   LargestFirst: {'InsufficientFunds' if lf is None else f'inputs {lf[0]} fee {lf[1]}'}")
    rng = random.Random(seed)
    fails = 0
    dust_inputs = {}
    extra = 0
    ok = 0
    best_fee = None if lf is None else lf[1]
    for _ in range(trials):
        path, r = default_algo(optional, rate, target, sat_w, rng)
        if r is None:
            fails += 1
            continue
        if path != "srd":
            continue
        sel, f = r
        ok += 1
        k = sum(1 for v in sel if v - inf <= 0)
        dust_inputs[k] = dust_inputs.get(k, 0) + 1
        # value lost versus the cheapest valid selection: fee paid minus fee of best, minus dust value consumed
        # (dust value ends up in change, so the net loss is fee_extra - dust_value)
        if best_fee is not None:
            # net value lost = extra fee paid - value of the extra inputs (which ends up in change)
            extra += (f - best_fee) - (sum(sel) - sum(lf[0]))
    print(f"   Default (BnB -> SingleRandomDraw), {trials} draws: InsufficientFunds {fails} ({100*fails/trials:.1f}%),"
          f" success {ok}")
    if ok:
        print(f"   negative-effective-value inputs per successful spend: "
              + ", ".join(f"{k}: {n}" for k, n in sorted(dust_inputs.items()))
              + f"; mean {sum(k*n for k, n in dust_inputs.items())/ok:.3f}")
        if best_fee is not None:
            print(f"   mean net value lost vs. the LargestFirst selection (negative = gain): {extra/ok:.1f} sat per spend")
    print()


if __name__ == "__main__":
    # A: default budget (no TxBuilder options), stateless SHRINCS leaf; 2 sat/vB.
    run("A: default budget, one 100,000 + five 2,000 sat UTXOs, send 50,000",
        [100_000] + [2_000] * 5, 50_000, 2, 5867)
    # B: same budget; a spend that is feasible from the single positive UTXO.
    run("B: default budget, one 10,000 + ten 2,000 sat UTXOs, send 6,000",
        [10_000] + [2_000] * 10, 6_000, 2, 5867)
    # C: example's stateful sizing (lower bound: first stateful signature), 5 sat/vB, 330-sat dust.
    run("C: stateful-sized budget, one 200,000 + ten 330 sat UTXOs, send 100,000",
        [200_000] + [330] * 10, 100_000, 5, 638)
    # D: reference: same as A but a P2WPKH-sized input (108 WU satisfaction) at 2 sat/vB.
    run("D: reference P2WPKH-sized input, one 100,000 + five 294 sat UTXOs, send 50,000",
        [100_000] + [294] * 5, 50_000, 2, 108)
    # Break-even: smallest fee rate (sat/vB) at which a non-dust 330 sat P2MR UTXO has effective value <= 0
    for label, w in (("default 5867", 5867), ("stateful 638", 638), ("ecc 237", 237), ("p2wpkh 108", 108)):
        r = next(r for r in range(1, 100_000) if 330 - input_fee(r, w) <= 0)
        print(f"   330-sat output, {label} WU: effective value <= 0 from {r} sat/kwu = {r/250:.2f} sat/vB;"
              f" at 1 sat/vB any UTXO below {input_fee(250, w) + 1} sat is <= 0")
