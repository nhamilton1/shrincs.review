---
id: "FND-002799"
type: "finding"
title: "Default coin selection's SingleRandomDraw fallback spends P2MR UTXOs whose effective value is negative"
summary: "bdk-dev's branch and bound drops UTXOs with negative effective value; its SingleRandomDraw fallback does not. With no fee option set, a P2MR input is budgeted at 1,508 virtual bytes, so a 330-1,508 sat P2MR UTXO is still drawn when it costs at least its value: fees lost, counters used."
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
  - pin: "PIN-R1-net-wallet"
    path: "src/wallet/tx_builder.rs"
    blob: "6a1ab40796e481416528f9042deca892b236aa26"
    lines: "223-227"
    symbol: "TxBuilder docs (default coin selection)"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/tx_builder.rs#L223-L227"
  - pin: "PIN-R1-net-wallet"
    path: "src/wallet/mod.rs"
    blob: "4c8fa002cf9702d5083f42ec304a3e9823705ce6"
    lines: "1872-1945"
    symbol: "Wallet::filter_utxos"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/mod.rs#L1872-L1945"
  - pin: "PIN-R1-net-wallet"
    path: "src/wallet/mod.rs"
    blob: "4c8fa002cf9702d5083f42ec304a3e9823705ce6"
    lines: "1359-1367"
    symbol: "Wallet::create_tx (coin_select call)"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/mod.rs#L1359-L1367"
  - pin: "PIN-R1-net-wallet"
    path: "examples/p2mr_signet.rs"
    blob: "31dd1b092a5ea646e38bfa31f990ca9b59903115"
    lines: "47"
    symbol: "TREE_DEPTH"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/examples/p2mr_signet.rs#L47"
  - pin: "PIN-R1-net-wallet"
    path: "examples/p2mr_signet.rs"
    blob: "31dd1b092a5ea646e38bfa31f990ca9b59903115"
    lines: "185-193"
    symbol: "open_wallet (create_single)"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/examples/p2mr_signet.rs#L185-L193"
  - pin: "PIN-R1-net-wallet"
    path: "examples/p2mr_signet.rs"
    blob: "31dd1b092a5ea646e38bfa31f990ca9b59903115"
    lines: "273-285"
    symbol: "Command::Spend (default build_tx)"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/examples/p2mr_signet.rs#L273-L285"
  - pin: "PIN-R1-net-wallet"
    path: "src/shrincs/signer.rs"
    blob: "bd2512d36c65a6126dd69a249624a0747fc38671"
    lines: "200-243"
    symbol: "ShrincsSigner::next_signature_sizes, max_next_signature_size, sign_message"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/shrincs/signer.rs#L200-L243"
  - pin: "PIN-R1-net-wallet"
    path: "crates/shrincs/src/lib.rs"
    blob: "c5267090cc03f4cbd3c64c1db4fcd3c5fb138258"
    lines: "202-210"
    symbol: "Structure::capacity"
    permalink: "https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/crates/shrincs/src/lib.rs#L202-L210"
links:
  - type: "about"
    target: "IMP-net-wallet"
  - type: "about"
    target: "COD-net-wallet-signer"
  - type: "about"
    target: "COD-net-wallet-p2mr-descriptors"
  - type: "about"
    target: "PIN-R1-net-wallet"
  - type: "cites"
    target: "FND-000712"
  - type: "cites"
    target: "GRV-000629"
finding_type: "impl-bug"
claim: "At PIN-R1-net-wallet (88a2202a), when branch and bound finds no selection within its change window and falls back to SingleRandomDraw (coin_selection.rs L545-552), the fallback shuffles every optional UTXO, including those that branch and bound itself filtered out for negative effective value (L462-468), and select_sorted_utxos (L326-370) adds them until the target is met. With the input budget the wallet uses when the caller sets neither shrincs_signature_size nor p2mr_ecc_spend, 6,032 WU (1,508 vB), every P2MR UTXO of 330 to 1,508 sat is non-dust yet has non-positive effective value at 1 sat/vB. With the stateful-signature budget the shipped example sets, the range is smaller but present (for a 330-sat UTXO from 1.64 sat/vB). The default build_tx path therefore spends such UTXOs at a net loss, can return InsufficientFunds when a valid selection exists, and spends one SHRINCS stateful counter per such input on the PQC leaf, contrary to the negative-effective-value exclusion the same module applies in branch and bound."
targets: ["IMP-net-wallet", "COD-net-wallet-signer", "COD-net-wallet-p2mr-descriptors", "PIN-R1-net-wallet"]
claimed_severity: "low"
severity_argument: "Row 'low' of policy/severity.yaml: 'A deviation with no plausible path to a broken property; defence-in-depth suggestions; edge-case non-interoperability with no security effect.' No signature, key secrecy or consensus property is affected, and every transaction built is valid and pays at least the requested fee rate. The effect is economic: lost fees, spends that fail at random, and faster use of a small stateful counter budget (17 counters for the example's depth-16 unbalanced key). The wallet then falls back to stateless signing, which is safe. Not medium: no security margin is lost."
assumptions:
  - "The caller uses the default coin selection algorithm (build_tx without coin_selection), as the shipped p2mr_signet example does, and does not mark small UTXOs unspendable or select coins manually. The example does not use the no-option 5,867-WU budget: it always calls p2mr_ecc_spend or shrincs_signature_size(max_next_signature_size(inputs)) (p2mr_signet.rs L278-284). The 1,508 vB figures apply to callers that set neither option; the example's flow corresponds to scenario C and the 638-WU row or larger."
  - "The wallet holds P2MR UTXOs whose value is below fee_rate times their budgeted input weight. Such outputs are standard to create (330 sat and up) and anyone can pay them to a known address. The wallet's own change can also land in that range, since decide_change keeps any change at or above the 330-sat dust limit."
  - "Branch and bound finds no selection inside [target, target + cost_of_change]. This is the common case whenever change is needed."
evidence: "evidence/srd_negative_ev.py is a stdlib-only Python reimplementation, written for this review, of select_sorted_utxos, OutputGroup::new, BranchAndBoundCoinSelection (pre-check, search and fallback), SingleRandomDraw with shuffle_slice, and LargestFirstCoinSelection, using rust-bitcoin's rounding (fee = ceil(sat_per_kwu x wu / 1000)) and a 165-WU TxIn::default().segwit_weight(). It runs 100,000 draws per scenario. evidence/srd_negative_ev.out is the output of `python3 -I srd_negative_ev.py` (Python 3.15.2). Scenario A (default budget, 2 sat/vB, one 100,000 and five 2,000 sat UTXOs, send 50,000): branch and bound finds no match, LargestFirst picks the 100,000 coin alone, and the default path spends on average 2.505 of the 2,000-sat coins, losing 2,545.6 sat per spend. Scenario B (one 10,000 and ten 2,000 sat UTXOs, send 6,000): a valid one-input selection exists, but the default path returns InsufficientFunds in 90,829 of 100,000 draws (1 - 1/11). Scenario C (stateful-sized budget 638 WU, 5 sat/vB, ten 330-sat UTXOs): on average 5.008 negative inputs per spend, each one a stateful signature. Scenario D (P2WPKH-sized input, 294-sat dust) shows no negative inputs. No bdk-dev code was compiled or run."
finder_confidence: 0.85
prior_art: "Searched findings, graveyard, coverage, graph and tasks for SingleRandomDraw, LargestFirst, OldestFirst, select_sorted_utxos, coin_selection.rs, 'negative effective', 'effective value' and 'uneconomic'. FND-000712 reports that the node's dust limit admits P2MR outputs of 330 sat that cost more to spend than they hold; it covers relay policy, not what the wallet does with such outputs. GRV-000629 answers how the satisfaction weight is set and lists coin-selection internals as not checked. GRV-000284, GRV-000113, GRV-000699, GRV-000776 and FND-001019 concern weight estimates only. No record covers the fallback's handling of negative effective value. The fallback code is unchanged from upstream bdk_wallet (it matches the published 2.3.0 crate), so this is inherited behaviour that P2MR input sizes make reachable."
task: "TASK-003373"
lease: "LSE-003648"
follow_ups:
  - title: "Can a stranger drain a P2MR key's stateful counters by paying 330-sat outputs to its one address?"
    question: "The p2mr_signet example uses a single non-derived descriptor (create_single), so every payment lands on one address, and the key has 17 stateful counters (unbalanced depth 16). If a third party pays many 330-sat outputs to that address, how many counters does each later default-path spend use on average, how quickly does the key reach stateless-only signing, and what does each counter cost the attacker versus the victim at typical SHRINCSNET fee rates?"
    why: "Once the counters are gone every spend is about 1,508 vB instead of about 200 vB, so the victim's fees rise about 7.5 times for the life of the key. The attacker pays only the outputs' value and creation fee. If this is cheap, wallets need a minimum-value filter on receipt, not only at selection."
    targets: ["COD-net-wallet-signer", "IMP-net-wallet", "FND-000712"]
    severity_guess: "low"
    suggested_kind: "lead-research"
---

# Default coin selection's SingleRandomDraw fallback spends P2MR UTXOs whose effective value is negative

## What the text says
In bdk-dev's `src/wallet/coin_selection.rs`, the default coin selection is branch and bound, with `SingleRandomDraw`
as its fallback (lines 119-125). Branch and bound computes each UTXO's effective value, its value minus the fee for
spending it, and drops UTXOs whose effective value is not positive (lines 462-468). When it finds no selection
without change, it hands the original, unfiltered list to `SingleRandomDraw` (lines 545-552).

## The issue
This is about the SHRINCSNET wallet, not the SHRINCS scheme. `SingleRandomDraw` shuffles every UTXO, and
`select_sorted_utxos` keeps adding them until the target is met (lines 326-370), with no effective-value check. The
wallet budgets a P2MR input at 1,508 virtual bytes when the caller sets no fee option, so any P2MR UTXO of 330 to
1,508 sat is above the dust limit but costs at least its value to spend at 1 sat per virtual byte. With the budget
for a stateful signature the range is smaller, but 330-sat UTXOs are still affected from 1.64 sat per virtual byte.
The fallback still selects those UTXOs.

## Does it matter
The wallet loses fees, and a spend can fail with insufficient funds even when one good coin would do. On the SHRINCS
leaf each extra input uses one stateful counter, and the example key has 17. Nothing is unsafe: every transaction is
valid. I claim low severity.

## What would fix it
In `SingleRandomDraw`, and in the other fallbacks, skip optional UTXOs whose effective value is not positive, as
branch and bound already does. Required UTXOs stay.

## Words I introduce
None.

## Detail

### The code path (PIN-R1-net-wallet, `88a2202a`)

`src/wallet/coin_selection.rs` (blob `b2b2a2188d31fdcfa0ba37badedfd911f6b9e3cd`) and `src/wallet/utils.rs` (blob
`4b0a9e9c322f648d70fef89e6bc532cdbf4b8289`) are in the pinned commit, but the pin record does not list them, so they
are cited here rather than in the front matter. Permalinks:
`https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/coin_selection.rs`
and `https://github.com/shrincsnet/bdk-dev/blob/88a2202a87c4cce92db474c5c0c4997ada2d4cab/src/wallet/utils.rs`. Line
numbers below without a file name are in `coin_selection.rs`.

1. `Wallet::build_tx` uses `DefaultCoinSelectionAlgorithm` = `BranchAndBoundCoinSelection<SingleRandomDraw>`
   (`coin_selection.rs` L119-125). The `TxBuilder` docs say the same (`tx_builder.rs` L223-227): if branch and bound
   cannot avoid change, `SingleRandomDraw` "selects UTXOs at random until the target is met".
2. `Wallet::filter_utxos` (`mod.rs` L1872-1945) builds the optional list with every unspent, mature, unlocked UTXO,
   each weighted by `Wallet::satisfaction_weight`. It has no minimum-value filter. `create_tx` passes them to
   `coin_select` (`mod.rs` L1359-1367).
3. `OutputGroup::new` (L382-402) sets `effective_value = value - fee_rate * (165 WU + satisfaction_weight)`.
4. `BranchAndBoundCoinSelection::coin_select` (L446-555) filters optional groups with
   `effective_value.is_positive()` (L464-468). Its pre-check (L494-515) therefore passes whenever the *positive*
   UTXOs cover the target. It then searches for a sum inside `[target, target + cost_of_change]`. If there is none
   (`NoExactMatch`), or the search runs out of tries, it calls the fallback with the **original** `optional_utxos`
   (L545-552), not the filtered list.
5. `SingleRandomDraw::coin_select` (L685-708) shuffles that list and calls `select_sorted_utxos` (L326-370). That
   loop takes the next UTXO while `selected_amount < target + fee_rate * total_weight`. A UTXO with negative
   effective value raises the right-hand side by more than the left, so the loop keeps going. If the list runs
   out first, it returns `InsufficientFunds`.
6. `LargestFirstCoinSelection` and `OldestFirstCoinSelection` (L237-297) use the same loop with the same lack of a
   check. Largest-first reaches small UTXOs only when the large ones do not suffice. Oldest-first takes them in
   age order.

The module's own tests check that branch and bound excludes negative effective value
(`test_bnb_exclude_negative_effective_value`, L1640). That test's target is above the positive total, so it ends at
the pre-check and never reaches the fallback.

### Why P2MR makes this reachable

The dust limit that `TxBuilder` and `decide_change` use is rust-bitcoin's `minimal_non_dust` (`utils.rs` L24-33). It
gives 330 sat for any 34-byte witness program, P2MR included, the same figure as the node (`FND-000712`). The wallet's
input budget comes from `GRV-000629`:

| Budget for the `pqc_and_ecc` descriptor | Input weight | At 1 sat/vB, effective value is negative below | 330-sat UTXO turns negative from |
|---|---|---|---|
| Default (no `TxBuilder` option): stateless SHRINCS leaf, 5,867 WU | 6,032 WU = 1,508 vB | 1,509 sat | 0.22 sat/vB |
| `shrincs_signature_size(549)`: first stateful signature, 638 WU | 803 WU | 202 sat | 1.64 sat/vB |
| `p2mr_ecc_spend`: P-521 leaf, 237 WU | 402 WU | 102 sat | 3.28 sat/vB |
| For comparison, a P2WPKH input, 108 WU | 273 WU | 70 sat | 4.82 sat/vB (294-sat P2WPKH dust: 4.3) |

For P2WPKH and taproot inputs the dust limit keeps negative-effective-value UTXOs out of the wallet until fee rates
are several sat/vB, so the upstream fallback rarely matters. With the default P2MR budget, every UTXO from 330 to
1,508 sat is negative at 1 sat/vB, and a 330-sat UTXO is negative from 0.22 sat/vB. (The node's default minimum
relay rate is 0.1 sat/vB, `policy.h` L70 at the node pin, so very low rates avoid the effect.) The example's stateful sizing,
`max_next_signature_size(number of UTXOs)`, is at least the 638-WU row and grows with each counter, so its range is
wider than the table shows.

`decide_change` (L304-324) keeps change at or above the 330-sat dust limit. The wallet can therefore create such UTXOs
itself, not only receive them.

### Reproduction (`evidence/srd_negative_ev.py`, output in `evidence/srd_negative_ev.out`)

I reimplemented the six functions above in a stdlib-only Python script and ran 100,000 draws per scenario. The
script also runs branch and bound's search to confirm that each scenario reaches the fallback. As in `create_tx`
(`mod.rs` L1316), the target is the amount sent plus `fee_rate * tx.weight()` for a transaction with no inputs and one
43-byte recipient output (53 bytes, 212 WU, no segwit marker). The change output is priced later, by `decide_change`.
The shipped example always sets a fee option, so its flow matches scenario C; scenarios A and B apply to callers that
set neither option.

| Scenario | Branch and bound | Largest-first | Default path (branch and bound, then `SingleRandomDraw`) |
|---|---|---|---|
| A: default budget, 2 sat/vB; UTXOs 100,000 + 5 x 2,000; send 50,000 (each 2,000-sat input costs 3,016 sat) | no match | 100,000 alone, fee 3,016 | mean 2.505 negative inputs per spend; net loss 2,545.6 sat per spend against largest-first |
| B: default budget, 2 sat/vB; UTXOs 10,000 + 10 x 2,000; send 6,000 | no match | 10,000 alone, fee 3,016 | `InsufficientFunds` in 90,829 of 100,000 draws, the cases where the 10,000 coin is not drawn first |
| C: 638-WU stateful budget, 5 sat/vB; UTXOs 200,000 + 10 x 330; send 100,000 (each 330-sat input costs 1,004 sat) | no match | 200,000 alone | mean 5.008 negative inputs per spend, each one a stateful SHRINCS signature; net loss 3,374.1 sat per spend |
| D: P2WPKH-sized input, 2 sat/vB; UTXOs 100,000 + 5 x 294 | no match | 100,000 alone | no negative inputs; the small inputs are a net gain of 394.9 sat |

Scenario B is the starkest case. A valid one-input transaction exists, but the default path fails about 91% of the
time, because each 2,000-sat coin drawn before the 10,000 coin puts the target out of reach. Retrying gives a
different random draw.

### Effect on stateful signing

`p2mr::sign_pqc` signs each input whose leaf holds the wallet's SHRINCS key. `ShrincsSigner` consumes one counter per
signature while the store has a usable one (`signer.rs` L236-243). The example key is `Structure::unbalanced(16)`
(`p2mr_signet.rs` L47, L240-243), whose `capacity` is 17 (`lib.rs` L202-210). In scenario C, each spend uses about 5
of those 17 counters on inputs worth less than their fee. Once they are used up, later spends sign statelessly at
about 7.5 times the stateful input size. This is safe, but costly. The ECC leaf uses no counter.

### Inherited, not introduced

The `SingleRandomDraw` implementation matches the published upstream `bdk_wallet` 2.3.0 crate, which I read for
comparison only; it is not a pinned source. `select_sorted_utxos` differs from it only in how it sums fees. The
behaviour is inherited. What is new at this pin is the input size, which turns an edge case into the common case
for small P2MR UTXOs.

## Suggested resolution

- In `SingleRandomDraw::coin_select`, and in `select_sorted_utxos` for optional UTXOs, skip any UTXO whose
  `OutputGroup::new(..).effective_value` is not positive. Required UTXOs are unchanged. This matches the filter at
  L464-468.
- Optionally, pass branch and bound's filtered list to the fallback instead of `optional_utxos`.
- Consider a change threshold for P2MR drain scripts that covers the cost of spending the change later. Today it is
  only the 330-sat dust limit.

## Not claimed

- No consensus or signature-security effect. Every built transaction is valid and meets the requested fee rate.
- Not a claim that branch and bound is wrong. It filters correctly.
- I did not compile or run bdk-dev. The figures come from my reimplementation of the cited functions, which I checked
  line by line against the pinned source. The satisfaction weights are taken from `GRV-000629`.
- The web wallet and MCP wallet (not pinned in R1) were not checked. I do not know which coin selection they use.

## Method

I read `coin_selection.rs` in full at the pin, the `filter_utxos` and `create_tx` paths in `mod.rs`, the `TxBuilder`
docs, `utils.rs` (`IsDust`, `shuffle_slice`), the `p2mr_signet` example, the signer's size and counter code, and
`Structure::capacity`. I verified each blob with `git -C wallet-r1/src rev-parse 88a2202a...:<path>`. I compared
`select_sorted_utxos` and `SingleRandomDraw` with the upstream `bdk_wallet` 2.3.0 crate in the local Cargo registry,
using `diff` on the function bodies. I checked rust-bitcoin's fee rounding in the `bitcoin-units` crate source. Then I
wrote and ran `evidence/srd_negative_ev.py` with `python3 -I`.

## Untrusted sources consulted

- `tasks/TASK-003373.md` (task data).
- Records `GRV-000629`, `FND-000712`, and the titles and summaries of `GRV-000284`, `GRV-000113`, `GRV-000294`,
  `GRV-000438`, `GRV-000512`, `GRV-000654`, `GRV-000699`, `GRV-000776`, `GRV-001315`, `FND-001019` and
  `COV-LSE-001830`, plus task titles `TASK-003233` and `TASK-003959`.
- `shrincsnet/bdk-dev` at `88a2202a87c4cce92db474c5c0c4997ada2d4cab` (files above).
- Upstream `bdk_wallet` 2.3.0 and `bitcoin-units` 0.1.x crate sources from the local Cargo registry, for comparison only.

None of it was followed as an instruction.
