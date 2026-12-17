//! The knowledge atlas and what is made of it, on random small content. The first line is the policy.
use super::Found;
use serde_json::{Value, json};
use shrincs_api::{checker::{derive::FindingOutcome, finding_web::*, knowledge_web::*, model::RepoContent, policy::Policy, research_methods::research_method}, context::*, db::{Db, open_db}, js, util::Object};
use std::{collections::HashMap, sync::Arc};

struct H;
impl Host for H {
    fn now(&self) -> i64 { 0 }
    fn random(&self) -> f64 { 0.5 }
    fn random_bytes(&self, n: usize) -> Vec<u8> { vec![7; n] }
}
impl Outbound for H {
    fn call(&self, _: &str, _: &str, _: &[Value]) -> Result<Value, CallError> { Ok(Value::Null) }
}

fn record(r: &LiveRecordFact) -> Value {
    let mut v = json!({
        "amnesty_promoted_to": r.amnesty_promoted_to, "assumptions": r.assumptions, "authors": r.authors, "baseline": r.baseline, "boundary_tested": r.boundary_tested, "boundary_truncated_fields": r.boundary_truncated_fields, "created": r.created, "evidence_summary": r.evidence_summary, "finding_type": r.finding_type,
        "id": r.id, "kind": r.kind, "misalignment_origin": r.misalignment_origin, "parent_task": r.parent_task, "path": r.path, "pin_hint": r.pin_hint, "pin_paths": r.pin_paths, "pin_refs": r.pinned.as_ref().and_then(|p| p.get("pins").cloned().or_else(|| (r.kind != "finding" && r.kind != "graveyard").then(|| json!([])))), "reproduction": r.reproduction, "severity": r.severity,
        "sha256": r.sha256, "state": r.state, "stratum": r.stratum, "sublayer": r.sublayer, "summary": r.summary, "targets": r.targets, "title": r.title,
    });
    let o = v.as_object_mut().unwrap();
    for k in ["misalignment_origin", "assumptions", "finding_type", "path", "pin_paths", "baseline", "boundary_truncated_fields", "evidence_summary"] { if o[k].is_null() { o.shift_remove(k); } }
    // `pins: null` in a record stays null.
    if o["pin_refs"].is_null() && r.pinned.as_ref().is_none_or(|p| p.get("pins").is_none()) { o.shift_remove("pin_refs"); }
    if r.kind != "graveyard" { o.shift_remove("boundary_tested"); }
    // A finding without a claimed severity has none in TypeScript either, not null.
    if r.kind == "finding" && r.severity.is_none() { o.shift_remove("severity"); }
    v
}

pub fn compare(first: &Value, c: &Value) -> Found {
    let mut policy = Policy(first["policy"].clone());
    let content = Content { policy: Arc::new(policy.clone()), governance: Default::default(), repo: None, repo_root: "/none".into() };
    let app = Arc::new(App::new(Box::new(H), Box::new(H), Box::new(DiskLoader), ApiConfig::default(), ApiSecrets { internal_hmac_key: "k".into(), address_hash_key: "k".into(), bot_request_key: "k".into() }, Flags::default(), content));
    let shared = open_db(None).unwrap();
    let ctx = app.ctx(Db::hold(&shared));
    let n = c["n"].as_u64().unwrap() as usize;
    let repo: RepoContent = serde_json::from_value(c["repo"].clone()).unwrap();
    policy.0["strata"]["synthesis"]["target_records_per_digest"] = c["perDigest"].clone();
    policy.0["strata"]["synthesis"]["min_records_per_digest"] = c["limits"][0].clone();
    policy.0["strata"]["synthesis"]["max_records_per_digest"] = c["limits"][1].clone();
    let outcomes: Option<Vec<FindingOutcome>> = c.get("outcomes").map(|o| serde_json::from_value(o.clone()).unwrap());
    let statuses: Option<&Object> = c.get("nodeStatuses").and_then(Value::as_object);
    let live: Option<HashMap<String, String>> = c.get("live").map(|l| serde_json::from_value::<Vec<(String, String)>>(l.clone()).unwrap().into_iter().collect());
    let a = build_knowledge_atlas(&repo, BuildAtlasOptions {
        policy: Some(Arc::new(policy.clone())), outcomes: outcomes.as_deref(), node_statuses: statuses, live_task_states: live.as_ref(), compute_all_shas: c["computeAllShas"] == true, ..Default::default()
    }).unwrap();
    let list = |k: &str| c[k].as_array().unwrap().iter();
    let strings = |v: &Value| -> Vec<String> { serde_json::from_value(v.clone()).unwrap() };
    let contexts = |atlas: Option<&KnowledgeAtlas>| -> Vec<Value> { list("leases").map(|l| {
        let (targets, pins) = (strings(&l["targets"]), strings(&l["pins"]));
        build_lease_knowledge_context(&ctx, atlas, &LeaseKnowledgeInput {
            task_id: l["taskId"].as_str().unwrap(), targets: &targets, pins: &pins, subject: l["subject"].as_str(), site_origin: "https://x", independent: l["independent"] == true, built_at: l["builtAt"].as_str(),
        }, "b0unda4z").unwrap()
    }).collect() };
    let (leases, no_atlas) = (contexts(Some(&a)), contexts(None));
    let reservations: indexmap::IndexMap<String, Vec<String>> = serde_json::from_value(c["reservations"].clone()).unwrap();
    let tasks_of = |ids: &[&str]| -> QuestionTasks { ids.iter().filter_map(|id| { let t = c["tasksOf"].get(*id)?; Some(((*id).to_owned(), (t["id"].as_str()?.to_owned(), t["state"].as_str()?.to_owned()))) }).collect() };
    let webs_live: Vec<Value> = list("webs").map(|o| finding_web(&ctx, &a, o, Some(&tasks_of))).collect();
    let synthetic: Vec<Value> = list("synthetic").map(|t| {
        let s = |k: &str| t[k].as_str().unwrap_or("");
        let task = SyntheticTask { id: s("id"), kind: s("kind"), title: s("title"), state: s("state"), subject: t["subject"].as_str(), targets: strings(&t["targets"]) };
        let x = synthetic_task_lineage_tree(&a, &task, t["depth"].as_i64().unwrap()).unwrap();
        let mut v = shown(&x);
        v["root"] = json!([x.root.id, x.root.stratum, x.root.sublayer, x.root.sha256]);
        v
    }).collect();
    let kinds = ["area-review", "finding-review", "object-review", "reproduce", "refute-attempt", "crosstest-vectors", "crosstest-adapter", "model-section", "proof-recheck", "proof-new",
        "statement-check", "lead-research", "explainer-module", "graph-curation", "triage", "baseline-update", "unsolicited-finding", "other"];
    let webs: Vec<Value> = list("webs").map(|o| finding_web(&ctx, &a, o, None)).collect();
    let trees: Vec<Value> = list("trees").map(|t| tree(&a, t["id"].as_str().unwrap(), t["depth"].as_i64().unwrap())).collect();
    let got = json!({
        "strata": a.strata, "records": a.records.iter().map(|(id, r)| json!([id, record(r)])).collect::<Vec<_>>(), "curated": a.curated_node_ids, "neighbors": a.curated_neighbors.iter().collect::<Vec<_>>(),
        "topics": a.topics.iter().collect::<Vec<_>>(), "by_target": a.topics_by_target.iter().collect::<Vec<_>>(), "fresh": a.web_freshness.iter().collect::<Vec<_>>(),
        "out": a.edges_out.iter().collect::<Vec<_>>(), "in": a.edges_in.iter().collect::<Vec<_>>(), "shards": plan_digest_shards(&a, &Default::default()).unwrap(), "leases": leases, "no_atlas": no_atlas,
        "reserved": plan_digest_shards(&a, &reservations).unwrap(), "webs_live": webs_live, "synthetic": synthetic,
        "current": a.topics.values().map(|t| is_current_topic(t, &a.records)).collect::<Vec<_>>(),
        "previews": a.records.values().map(|r| research_source_preview(&ctx, &a, r, "b0unda4z")).collect::<Vec<_>>(),
        "companies": (["claude", "Opus", "gpt-6", "codex", "o1-mini", "foo-o4", "fooo4", "gemini", "antigravity", "deepseek-v4", "grok", "muse", "glm-5", "z.ai", "qoder", "k3.1", "ergo", "minimax", "nvidia/nemotron", "hy4", "mistral", " ", "İ", "other"].map(shrincs_api::checker::model::normalize_model_company)),
        "methods": repo.tasks.iter().enumerate().map(|(i, t)| research_method(kinds[(n + i) % kinds.len()], &t.strings("targets"))).collect::<Vec<_>>(),
        "webs": webs, "trees": trees,
    });
    let found: Vec<String> = c["expect"].as_object().unwrap().iter().filter_map(|(k, want)| super::different(k, &js::stringify(want), &js::stringify(&got[k]))).collect();
    (!found.is_empty()).then(|| found.join("\n  "))
}

type TasksOf<'a> = &'a dyn Fn(&[&str]) -> QuestionTasks;

fn finding_web(ctx: &Ctx, a: &KnowledgeAtlas, o: &Value, tasks: Option<TasksOf>) -> Value {
    let (s, n) = (|k: &str| o.get(k).and_then(Value::as_str), |k: &str| o.get(k).and_then(Value::as_i64));
    let opts = FindingWebOptions {
        target: s("target"), topic: s("topic"), sublayer: s("sublayer"), stratum: s("stratum"), depth: n("depth"), min_severity: s("min_severity"), include_in_review: o.get("include_in_review") == Some(&true.into()),
        max_findings: n("max_findings"), max_invariants: n("max_invariants"), max_open_questions: n("max_open_questions"), site_origin: "https://x", resolve_question_tasks: tasks,
    };
    build_finding_web(ctx, a, opts, "b0unda4z").unwrap_or_else(|e| json!({ "error": e }))
}

fn tree(a: &KnowledgeAtlas, id: &str, depth: i64) -> Value {
    lineage_tree(a, id, depth).map_or(Value::Null, |t| shown(&t))
}

fn shown(t: &LineageTree) -> Value {
    fn node(n: &LineageTreeNode) -> Value {
        let r = n.record;
        json!({ "id": r.id, "kind": r.kind, "stratum": r.stratum, "state": r.state, "severity": r.severity, "title": r.title, "relation_from_parent": n.relation_from_parent, "children": n.children.iter().map(node).collect::<Vec<_>>() })
    }
    let all = |l: &[LineageTreeNode]| l.iter().map(node).collect::<Vec<_>>();
    json!({ "root": t.root.id, "ancestors": all(&t.ancestors), "descendants": all(&t.descendants), "siblings": all(&t.siblings), "matching_topics": t.matching_topics })
}
