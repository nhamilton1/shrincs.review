//! Read-only explanations for ledger adjustments (reversals and reconcile-adjust rows). They use the recorded event,
//! `reverses` linkage and the reversal's stored cause only: no current repository content, amounts, settlement or scoring.
//! Mirrors checker/src/ledger-reasons.ts.
use super::points::{RECONCILE_ADJUST_EVENT, is_reversal_event};

/// The reason code and a plain sentence that names the linked original row; None for an ordinary entry.
/// `original`: the event of a row of this ledger view, by its sequence number.
/// `reversal_reason`: the cause stored on the row at settlement (None on legacy rows and non-reversals).
pub fn explain_ledger_entry<'a>(
    event: &str,
    reverses: Option<i64>,
    reversal_reason: Option<&str>,
    original: impl Fn(i64) -> Option<&'a str>,
) -> Option<(&'static str, String)> {
    if !is_reversal_event(event) {
        return None;
    }
    let link = match reverses.map(|seq| (seq, original(seq))) {
        Some((seq, Some(event))) => format!("seq {seq} ({event})"),
        Some((seq, None)) => format!("seq {seq} (not in this ledger view)"),
        None => "no linked entry".to_owned(),
    };
    if event == RECONCILE_ADJUST_EVENT {
        return Some(("repricing", format!("Amount changed while the outcome still stood (repricing); reverses {link}.")));
    }
    if let Some(reason) = reversal_reason.map(str::trim).map(|r| r.trim_end_matches('.')).filter(|r| !r.is_empty()) {
        return Some(("superseded", format!("{reason}; reverses {link}.")));
    }
    Some(("other", format!("Reason unknown: the ledger does not record why the outcome stopped standing; reverses {link}.")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_entries_have_no_explanation() {
        assert_eq!(explain_ledger_entry("finding-accepted", None, Some("ignored"), |_| None), None);
        assert_eq!(explain_ledger_entry("reconcile-adjust", None, None, |_| None).map(|(code, _)| code), Some("repricing"));
    }

    #[test]
    fn reconcile_adjust_is_always_repricing() {
        let (code, note) = explain_ledger_entry("reconcile-adjust", Some(1), Some("recorded but not a reversal"), |_| Some("graph-accepted")).unwrap();
        assert_eq!(code, "repricing");
        assert_eq!(note, "Amount changed while the outcome still stood (repricing); reverses seq 1 (graph-accepted).");
    }

    #[test]
    fn recorded_reversal_reason_is_surfaced_with_the_link() {
        let reason = "Outcome changed from refuted to accepted (review round 2; reviews REV-009371, REV-009430)";
        let (code, note) = explain_ledger_entry("reversal", Some(189710), Some(reason), |_| Some("refutation-correct")).unwrap();
        assert_eq!(code, "superseded");
        assert_eq!(note, "Outcome changed from refuted to accepted (review round 2; reviews REV-009371, REV-009430); reverses seq 189710 (refutation-correct).");
        assert!(!note.contains("Reason unknown"));
    }

    #[test]
    fn recorded_reason_is_trimmed_and_loses_trailing_periods() {
        for (stored, expected) in [
            ("  Outcome changed (round 1)  ", "Outcome changed (round 1); reverses no linked entry."),
            ("Outcome changed (round 1).", "Outcome changed (round 1); reverses no linked entry."),
            ("Outcome changed (round 1)...", "Outcome changed (round 1); reverses no linked entry."),
        ] {
            let (code, note) = explain_ledger_entry("reversal", None, Some(stored), |_| None).unwrap();
            assert_eq!(code, "superseded");
            assert_eq!(note, expected);
        }
    }

    #[test]
    fn legacy_rows_without_a_recorded_reason_still_explain_as_unknown() {
        for missing in [None, Some(""), Some("   "), Some("...")] {
            let (code, note) = explain_ledger_entry("reversal", Some(3), missing, |_| Some("finding-accepted")).unwrap();
            assert_eq!(code, "other");
            assert_eq!(note, "Reason unknown: the ledger does not record why the outcome stopped standing; reverses seq 3 (finding-accepted).");
        }
        let (code, note) = explain_ledger_entry("reversal", Some(8), None, |_| None).unwrap();
        assert_eq!(code, "other");
        assert_eq!(note, "Reason unknown: the ledger does not record why the outcome stopped standing; reverses seq 8 (not in this ledger view).");
    }

    #[test]
    fn unlinked_reversal_still_names_the_recorded_cause() {
        let (code, note) = explain_ledger_entry("reversal", None, Some("Outcome changed from accepted to refuted (review round 1)"), |_| None).unwrap();
        assert_eq!(code, "superseded");
        assert_eq!(note, "Outcome changed from accepted to refuted (review round 1); reverses no linked entry.");
    }
}
