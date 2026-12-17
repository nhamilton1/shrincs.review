//! Decimal co-author weights keep exact half-centipoint residuals and earlier-author tie order (#56707).
//! ADR-1004 assigns tied remainders to the earlier author; scaling weights must not change a split.
use shrincs_api::checker::points::split_half_even as split;

fn sum(parts: &[f64]) -> f64 {
    parts.iter().sum()
}

#[test]
fn exact_half_ties_follow_the_earlier_author_for_both_residual_directions() {
    // 75 cp at 18% / 82%: half-even starts at [14, 62], so subtract 1 from the earlier author.
    assert_eq!(split(75.0, &[0.18, 0.82]), [13.0, 62.0]);
    assert_eq!(split(75.0, &[18.0, 82.0]), [13.0, 62.0]);
    // 75 cp at 86% / 14%: half-even starts at [64, 10], so add 1 to the earlier author.
    assert_eq!(split(75.0, &[0.86, 0.14]), [65.0, 10.0]);
    assert_eq!(split(75.0, &[86.0, 14.0]), [65.0, 10.0]);
    assert_eq!(split(75.0, &[0.0, 0.18, 0.82]), [0.0, 13.0, 62.0]);
    assert_eq!(split(75.0, &[0.18, 0.82, 0.0]), [13.0, 62.0, 0.0]);
    assert_eq!(split(75.0, &[1.8e-8, 8.2e-8]), [13.0, 62.0]);
    // Residual-free decimals keep their exact shares.
    assert_eq!(split(100.0, &[0.18, 0.82]), [18.0, 82.0]);
}

#[test]
fn initial_shares_round_half_even_before_assigning_residuals() {
    // Raw shares 2.5 and 2.5 round to 2 each (even), leaving +1 for the earlier author.
    assert_eq!(split(5.0, &[1.0, 1.0]), [3.0, 2.0]);
    // Raw shares 3.5 and 3.5 round to 4 each (even), leaving -1 for the earlier author.
    assert_eq!(split(7.0, &[1.0, 1.0]), [3.0, 4.0]);
    assert_eq!(split(10.0, &[1.0, 1.0, 1.0, 1.0]), [3.0, 3.0, 2.0, 2.0]);
    // Raw shares 0.5 round to 0, not 1.
    assert_eq!(split(1.0, &[0.5, 0.5]), [1.0, 0.0]);
    assert_eq!(split(-1.0, &[0.5, 0.5]), [-1.0, 0.0]);
    assert_eq!(split(-5.0, &[1.0, 1.0]), [-3.0, -2.0]);
    assert_eq!(split(-7.0, &[1.0, 1.0]), [-3.0, -4.0]);
}

#[test]
fn signed_allocations_keep_tie_order_and_conserve_the_total() {
    assert_eq!(split(-2.0, &[0.05, 0.32, 0.32, 0.31]), [0.0, -1.0, -1.0, 0.0]);
    assert_eq!(split(-75.0, &[0.18, 0.82]), [-13.0, -62.0]);
    assert_eq!(split(-75.0, &[18.0, 82.0]), [-13.0, -62.0]);
    assert_eq!(split(-75.0, &[0.86, 0.14]), [-65.0, -10.0]);
    assert_eq!(split(-75.0, &[86.0, 14.0]), [-65.0, -10.0]);
    assert_eq!(split(-75.0, &[0.0, 0.18, 0.82]), [0.0, -13.0, -62.0]);
    for total in [75.0, -75.0, 3.0, -3.0, 5.0, -5.0] {
        assert_eq!(sum(&split(total, &[0.18, 0.82])), total);
    }
    for parts in [split(-1.0, &[0.5, 0.5]), split(-75.0, &[0.18, 0.82, 0.0])] {
        assert!(
            parts
                .iter()
                .all(|part| !(*part == 0.0 && part.is_sign_negative()))
        );
    }
    // Extreme scales stay conserved through the existing fallback ordering.
    assert_eq!(sum(&split(5.0, &[1.0, 1.0, 1e-90])), 5.0);
    assert_eq!(sum(&split(-5.0, &[1.0, 1.0, 1e-90])), -5.0);
}

#[test]
fn signed_splits_mirror_when_a_positive_weight_integral_share_has_zero_remainder() {
    assert_eq!(split(5.0, &[1.0, 1.0, 8.0]), [1.0, 0.0, 4.0]);
    assert_eq!(split(-5.0, &[1.0, 1.0, 8.0]), [-1.0, 0.0, -4.0]);
    assert_eq!(split(5.0, &[0.1, 0.1, 0.8]), [1.0, 0.0, 4.0]);
    assert_eq!(split(-5.0, &[0.1, 0.1, 0.8]), [-1.0, 0.0, -4.0]);
    // 15 arrives from the other residual direction; the negative still mirrors the positive.
    assert_eq!(split(15.0, &[1.0, 1.0, 8.0]), [2.0, 2.0, 11.0]);
    assert_eq!(split(-15.0, &[1.0, 1.0, 8.0]), [-2.0, -2.0, -11.0]);
    assert_eq!(split(15.0, &[0.1, 0.1, 0.8]), [2.0, 2.0, 11.0]);
    assert_eq!(split(-15.0, &[0.1, 0.1, 0.8]), [-2.0, -2.0, -11.0]);
}

#[test]
fn zero_weight_shares_stay_zero_and_unequal_remainders_are_ordered() {
    assert_eq!(split(75.0, &[0.0, 0.18, 0.82, 0.0]), [0.0, 13.0, 62.0, 0.0]);
    assert_eq!(
        split(-75.0, &[0.0, 0.18, 0.82, 0.0]),
        [0.0, -13.0, -62.0, 0.0]
    );
    assert_eq!(split(75.0, &[0.18, 0.0, 0.82]), [13.0, 0.0, 62.0]);
    assert_eq!(split(-75.0, &[0.18, 0.82, 0.0]), [-13.0, -62.0, 0.0]);
    assert_eq!(split(75.0, &[0.0, 0.0, 0.0]), [0.0, 0.0, 0.0]);
    assert_eq!(split(-75.0, &[0.0, 0.0]), [0.0, 0.0]);
    assert_eq!(split(0.0, &[0.18, 0.82]), [0.0, 0.0]);
    // Unequal remainders: subtract from the smallest / add to the largest.
    assert_eq!(split(11.0, &[1.0, 2.0, 3.0]), [2.0, 4.0, 5.0]);
    assert_eq!(split(11.0, &[0.1, 0.2, 0.3]), [2.0, 4.0, 5.0]);
    assert_eq!(split(101.0, &[0.18, 0.32, 0.5]), [18.0, 32.0, 51.0]);
    assert_eq!(split(101.0, &[18.0, 32.0, 50.0]), [18.0, 32.0, 51.0]);
}

#[test]
fn multi_author_ties_go_to_the_earlier_author() {
    assert_eq!(
        split(1.0, &[0.333333333333, 0.333333333334, 0.333333333333]),
        [0.0, 1.0, 0.0]
    );
    assert_eq!(
        split(-1.0, &[0.333333333333, 0.333333333334, 0.333333333333]),
        [0.0, -1.0, 0.0]
    );
    assert_eq!(split(1.0, &[0.5, 0.5]), [1.0, 0.0]);
    assert_eq!(split(-1.0, &[0.5, 0.5]), [-1.0, 0.0]);
}

#[test]
fn bounded_exact_path_retains_fallback_ordering_and_conservation() {
    // Relative decimal scales beyond the checked 128-bit range use the existing ordering.
    assert_eq!(split(5.0, &[1.0, 1.0, 1e-90]), [3.0, 2.0, 0.0]);
    assert_eq!(split(-5.0, &[1.0, 1.0, 1e-90]), [-3.0, -2.0, 0.0]);
    assert_eq!(split(5.0, &[1e-90, 1.0, 1.0]), [0.0, 3.0, 2.0]);
    assert_eq!(split(-5.0, &[1e-90, 1.0, 1.0]), [0.0, -3.0, -2.0]);
    assert_eq!(split(5.0, &[1.0, 1.0, 1e-40]), [3.0, 2.0, 0.0]);
    assert_eq!(split(-5.0, &[1.0, 1.0, 1e-40]), [-3.0, -2.0, 0.0]);
    // Totals outside the safe integer range also fall back while conserving the total.
    let unsafe_total = 2_f64.powi(53);
    assert_eq!(
        split(unsafe_total, &[0.18, 0.82]),
        [1621295865853379.0, 7385903388887613.0]
    );
    assert_eq!(
        split(-unsafe_total, &[0.18, 0.82]),
        [-1621295865853378.0, -7385903388887614.0]
    );
    assert_eq!(sum(&split(unsafe_total, &[0.18, 0.82])), unsafe_total);
    assert_eq!(sum(&split(-unsafe_total, &[0.18, 0.82])), -unsafe_total);
}

#[test]
fn decimal_weights_match_scaled_integer_weights_for_all_half_centipoint_pairs() {
    let (mut cases, mut changed) = (0, 0);
    for n in 1..=240 {
        for a in 1..100 {
            if n * a % 100 != 50 {
                continue;
            }
            cases += 1;
            let scaled = [a as f64, (100 - a) as f64];
            let decimal = [a as f64 / 100.0, (100 - a) as f64 / 100.0];
            let positive = split(n as f64, &scaled);
            let positive_decimal = split(n as f64, &decimal);
            let negative = split(-(n as f64), &scaled);
            let negative_decimal = split(-(n as f64), &decimal);
            if positive != positive_decimal {
                changed += 1;
            }
            assert_eq!(positive, positive_decimal, "n={n} a={a}");
            assert_eq!(negative, negative_decimal, "n={n} a={a}");
            let negated = positive
                .iter()
                .map(|part| if *part == 0.0 { 0.0 } else { -part })
                .collect::<Vec<_>>();
            assert_eq!(negative, negated, "n={n} a={a}");
            assert_eq!(sum(&positive), n as f64, "n={n} a={a}");
            assert_eq!(sum(&negative), -(n as f64), "n={n} a={a}");
        }
    }
    assert_eq!((cases, changed), (612, 0));
}
