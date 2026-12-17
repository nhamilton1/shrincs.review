//! Descriptive projections of merged evidence. Nothing here grants acceptance, changes credit or executes attachments.
//! Mirrors checker/src/research-evidence.ts.
use super::{
    derive::{DeriveContext, FindingOutcome, NodeAssessment, by_subject, derive_node_assessment, is_amnesty_promoted_graveyard, review_round},
    model::{EVIDENCE_METHODS, FindingBundle, RecordFile, RepoContent}, schema::GRAVEYARD_REASONS, text::locale_cmp,
};
use crate::{js, util::Res};
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;
use std::{collections::{HashMap, HashSet}, sync::Arc};

#[derive(Clone, Debug, Serialize)]
pub struct NarrowerClaim {
    pub review_id: String,
    /// Reviewer text. Envelope before sending to an agent.
    pub claim: String,
}

/// Per-method receipt polarity counts. Mirrors `EvidenceMethodResultCounts` in model.ts.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct MethodResultCounts {
    pub supports: usize,
    pub contradicts: usize,
    pub inconclusive: usize,
}

/// An absent field is left out. The order of the fields is that of the JSON.
#[derive(Clone, Debug, Default, Serialize)]
pub struct ResearchEvidence {
    /// "accepted" | "pending" | "closed" | "reported" | "verified" | "disputed" | "superseded"
    pub group: &'static str,
    /// `NodeAssessment::basis`.
    pub basis: &'static str,
    pub counted_reviews: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflicting_verdicts: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub narrower_claims: Option<Vec<NarrowerClaim>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reproduction: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub historical_reproductions: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excluded_reproductions: Option<usize>,
    /// Methods declared by current counted reviewers. Never inferred from prose, file names or links.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub methods: Option<Vec<&'static str>>,
    /// Per-method receipt polarity from current counted reviewers; methods with no receipts are left out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method_results: Option<IndexMap<&'static str, MethodResultCounts>>,
}

/// Current scope and reproducibility are distinct from a finding's disposition.
pub fn finding_evidence(bundle: &FindingBundle, outcome: Option<&FindingOutcome>) -> ResearchEvidence {
    let state = outcome.map_or(if bundle.withdrawal.is_some() { "withdrawn" } else { "in-review" }, |o| &o.state);
    let group = match state {
        "accepted" => "accepted",
        "intake-rejected" | "refuted" | "duplicate" | "withdrawn" | "rescoped" | "redacted" => "closed",
        _ => "pending",
    };
    let counted: HashSet<&str> = outcome.iter().flat_map(|o| &o.reviews).filter(|r| r.counted).map(|r| r.id.as_str()).collect();
    let basis = if outcome.and_then(|o| o.decided_by.as_deref()).is_some_and(|d| !d.is_empty()) {
        "maintainer"
    } else if outcome.and_then(|o| o.designation.as_ref()).is_some_and(|d| js::truthy(d.get("applied"))) {
        "designation"
    } else if group != "pending" && state != "withdrawn" && !counted.is_empty() {
        "reviews"
    } else {
        "none"
    };
    let base = ResearchEvidence { group, basis, counted_reviews: counted.len(), ..Default::default() };
    if state == "redacted" {
        return base;
    }
    let round = outcome.map_or_else(|| review_round(&bundle.finding), |o| o.review_round);
    let (mut narrowed, mut methods, mut attempts) = (vec![], HashSet::new(), HashSet::new());
    let mut result_counts = [[0usize; 3]; EVIDENCE_METHODS.len()];
    let (mut historical, mut excluded) = (0, 0);
    for r in bundle.reviews.iter().filter(|r| r.str("subject") == Some(bundle.finding.id())) {
        let reproduced = usize::from(r.str("reproduction") == Some("reproduced"));
        if review_round(r) < round {
            historical += reproduced;
            continue;
        }
        if !counted.contains(r.id()) {
            excluded += reproduced;
            continue;
        }
        attempts.insert(r.str("reproduction"));
        for receipt in r.get("evidence_receipts").and_then(Value::as_array).into_iter().flatten() {
            let Some(method) = receipt.get("method").and_then(Value::as_str) else { continue };
            methods.insert(method);
            let Some(result) = receipt.get("result").and_then(Value::as_str) else { continue };
            let Some(method_index) = EVIDENCE_METHODS.iter().position(|m| *m == method) else { continue };
            let result_index = match result {
                "supports" => 0,
                "contradicts" => 1,
                "inconclusive" => 2,
                _ => continue,
            };
            result_counts[method_index][result_index] += 1;
        }
        if let Some(claim) = r.str("narrower_claim").filter(|c| r.str("verdict") == Some("valid-narrower") && !js::trim(c).is_empty()) {
            narrowed.push(NarrowerClaim { review_id: r.id().to_owned(), claim: claim.to_owned() });
        }
    }
    narrowed.sort_by(|a, b| locale_cmp(&a.review_id, &b.review_id));
    let (yes, no) = (attempts.contains(&Some("reproduced")), attempts.contains(&Some("not-reproduced")));
    let method_results: IndexMap<&'static str, MethodResultCounts> = EVIDENCE_METHODS.iter().zip(result_counts).filter_map(|(method, [supports, contradicts, inconclusive])| {
        (supports + contradicts + inconclusive > 0).then_some((*method, MethodResultCounts { supports, contradicts, inconclusive }))
    }).collect();
    // Full and narrower support both support the finding. Preserve the narrower text separately.
    let positions = outcome.map_or(0, |o| usize::from(o.support > 0) + usize::from(o.refute > 0) + o.duplicate.len());
    ResearchEvidence {
        conflicting_verdicts: Some(positions > 1), narrower_claims: Some(narrowed),
        reproduction: Some(match (yes, no) {
            (true, true) => "mixed",
            (true, false) => "reproduced",
            (false, true) => "not-reproduced",
            _ if attempts.len() == 1 && attempts.contains(&Some("not-applicable")) => "not-applicable",
            _ => "not-attempted",
        }),
        historical_reproductions: Some(historical), excluded_reproductions: Some(excluded), methods: Some(EVIDENCE_METHODS.into_iter().filter(|m| methods.contains(m)).collect()),
        method_results: Some(method_results), ..base
    }
}

/// `graveyardEvidenceForRepo(repo, ctx)`. Index once per snapshot. Never infer independent support from a merged file or
/// missing policy context.
pub struct GraveyardEvidence<'a> {
    dctx: Option<&'a DeriveContext>,
    /// What `derive_all` found with the same context: the same assessment for every record that no other one supersedes.
    known: Option<&'a HashMap<String, NodeAssessment>>,
    reviews: HashMap<&'a str, Vec<Arc<RecordFile>>>,
    decisions: HashMap<&'a str, Vec<Arc<RecordFile>>>,
}

impl<'a> GraveyardEvidence<'a> {
    pub fn of(repo: &'a RepoContent, dctx: Option<&'a DeriveContext>, known: Option<&'a HashMap<String, NodeAssessment>>) -> GraveyardEvidence<'a> {
        let index = known.is_none() && dctx.is_some();
        GraveyardEvidence { dctx, known, reviews: if index { by_subject(&repo.reviews) } else { HashMap::new() }, decisions: if index { by_subject(&repo.decisions) } else { HashMap::new() } }
    }

    pub fn evidence(&self, g: &RecordFile, status: Option<&str>) -> Res<ResearchEvidence> {
        let reason = g.str("reason_code").and_then(|r| GRAVEYARD_REASONS.iter().copied().find(|x| *x == r)).unwrap_or("other");
        if status == Some("deprecated") || js::truthy(g.get("deprecated")) || is_amnesty_promoted_graveyard(g) {
            return Ok(ResearchEvidence { group: "superseded", basis: "none", reason_code: Some(reason), ..Default::default() });
        }
        let assessment = match (self.known, self.dctx) {
            (Some(known), _) => known.get(g.id()).copied(),
            (None, Some(dctx)) => {
                let of = |m: &HashMap<&str, Vec<Arc<RecordFile>>>| m.get(g.id()).cloned().unwrap_or_default();
                Some(derive_node_assessment(g, &of(&self.reviews), dctx, &[], &of(&self.decisions))?)
            }
            (None, None) => None,
        };
        let state = status.or(assessment.map(|a| a.status));
        let basis = assessment.filter(|a| Some(a.status) == state).map_or("none", |a| a.basis);
        let disputed = assessment.is_some_and(|a| a.disputed);
        // An accepted record describing a blocked or abandoned attempt says nothing about whether a claim held.
        let accepted = state == Some("accepted");
        let supported = accepted && !matches!(basis, "none" | "merge") && g.str("kind") == Some("null-result") && reason == "claim-survived";
        Ok(ResearchEvidence {
            group: if state == Some("rejected") || (!accepted && disputed) { "disputed" } else if supported { "verified" } else { "reported" },
            basis, counted_reviews: assessment.map_or(0, |a| a.counted_reviews), reason_code: Some(reason), conflicting_verdicts: (accepted && disputed).then_some(true), ..Default::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checker::derive::CountedReview;

    fn receipts(items: &[(&str, &str)]) -> Value {
        Value::Array(items.iter().map(|(method, result)| serde_json::json!({ "method": method, "result": result })).collect())
    }

    fn review(id: &str, round: i64, reproduction: &str, evidence_receipts: Value) -> Arc<RecordFile> {
        Arc::new(RecordFile {
            path: format!("findings/FND-000001/reviews/{id}.md"),
            body: String::new(),
            data: serde_json::json!({
                "id": id, "type": "review", "subject": "FND-000001", "review_round": round,
                "reproduction": reproduction, "verdict": "valid", "evidence_receipts": evidence_receipts,
            }),
        })
    }

    fn finding_bundle(reviews: Vec<Arc<RecordFile>>) -> FindingBundle {
        FindingBundle {
            dir: "findings/FND-000001".into(),
            finding: Arc::new(RecordFile {
                path: "findings/FND-000001/finding.md".into(),
                body: String::new(),
                data: serde_json::json!({ "id": "FND-000001", "type": "finding" }),
            }),
            reviews,
            decisions: vec![],
            withdrawal: None,
            evidence: vec![],
        }
    }

    fn outcome(ids: &[&str], round: i64) -> FindingOutcome {
        FindingOutcome {
            id: "FND-000001".into(),
            state: "in-review".into(),
            review_round: round,
            reviews: ids.iter().enumerate().map(|(i, id)| CountedReview {
                id: (*id).to_owned(),
                verdict: "valid".into(),
                duplicate_of: None,
                level: Some("medium".into()),
                counted: true,
                reason: None,
                reviewer: i as i64 + 2,
                tier: "T2".into(),
                badge: false,
                human_badge: false,
                created: None,
                review_round: Some(round),
            }).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn counts_receipt_polarity_per_method_for_current_counted_reviews() {
        let historical = review("REV-000001", 1, "reproduced", receipts(&[("derivation", "supports")]));
        let first = review("REV-000002", 2, "reproduced", receipts(&[
            ("runner", "contradicts"), ("source", "supports"), ("runner", "inconclusive"),
        ]));
        let second = review("REV-000003", 2, "not-reproduced", receipts(&[("runner", "supports"), ("proof", "inconclusive")]));
        let excluded = review("REV-000004", 2, "reproduced", receipts(&[("source", "contradicts")]));
        let bundle = finding_bundle(vec![historical, first.clone(), second.clone(), excluded]);
        let evidence = finding_evidence(&bundle, Some(&outcome(&[first.id(), second.id()], 2)));
        assert_eq!(evidence.methods, Some(vec!["source", "runner", "proof"]));
        let results = evidence.method_results.as_ref().unwrap();
        assert_eq!(results.keys().copied().collect::<Vec<_>>(), ["source", "runner", "proof"]);
        assert_eq!(results["source"], MethodResultCounts { supports: 1, contradicts: 0, inconclusive: 0 });
        assert_eq!(results["runner"], MethodResultCounts { supports: 1, contradicts: 1, inconclusive: 1 });
        assert_eq!(results["proof"], MethodResultCounts { supports: 0, contradicts: 0, inconclusive: 1 });
        assert_eq!(
            serde_json::to_string(&evidence).unwrap(),
            r#"{"group":"pending","basis":"none","counted_reviews":2,"conflicting_verdicts":false,"narrower_claims":[],"reproduction":"mixed","historical_reproductions":1,"excluded_reproductions":1,"methods":["source","runner","proof"],"method_results":{"source":{"supports":1,"contradicts":0,"inconclusive":0},"runner":{"supports":1,"contradicts":1,"inconclusive":1},"proof":{"supports":0,"contradicts":0,"inconclusive":1}}}"#,
        );
    }

    #[test]
    fn omits_zero_methods_and_ignores_unknown_methods_or_results() {
        let empty = review("REV-000001", 1, "reproduced", receipts(&[]));
        let none = finding_evidence(&finding_bundle(vec![empty.clone()]), Some(&outcome(&[empty.id()], 1)));
        assert_eq!(none.methods, Some(vec![]));
        assert_eq!(serde_json::to_value(&none).unwrap()["method_results"], serde_json::json!({}));

        let unknown = review("REV-000002", 1, "reproduced", receipts(&[("bogus", "supports"), ("source", "bogus")]));
        let evidence = finding_evidence(&finding_bundle(vec![unknown.clone()]), Some(&outcome(&[unknown.id()], 1)));
        assert_eq!(evidence.methods, Some(vec!["source"]));
        assert_eq!(serde_json::to_value(&evidence).unwrap()["method_results"], serde_json::json!({}));
    }

    #[test]
    fn graveyard_evidence_has_no_method_results_or_methods() {
        let repo = RepoContent::default();
        let entry = RecordFile {
            path: "graveyard/GRV-000001.md".into(),
            body: String::new(),
            data: serde_json::json!({
                "id": "GRV-000001", "type": "graveyard", "kind": "null-result", "subject": "SPC-root", "reason_code": "claim-survived",
                "evidence_receipts": [{ "method": "source", "result": "supports" }],
            }),
        };
        let evidence = GraveyardEvidence::of(&repo, None, None).evidence(&entry, Some("accepted")).unwrap();
        let value = serde_json::to_value(&evidence).unwrap();
        assert!(value.get("method_results").is_none());
        assert!(value.get("methods").is_none());
    }
}
