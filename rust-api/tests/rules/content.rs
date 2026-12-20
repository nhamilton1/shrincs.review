//! What the loader makes of whole content trees. Each begins with the line `tree <directory>`.
use rayon::prelude::*;
use serde_json::{Value, json};
use shrincs_api::{autoreview::finding_content_hash, checker::{loader, model::RecordFile}, js, util::sha256};
use std::{collections::HashMap, mem::take, path::Path, sync::Arc};

pub fn compare(lines: &[Value]) -> Vec<String> {
    let lines: Vec<&str> = lines.iter().map(|l| l.as_str().unwrap()).collect();
    let mut found = vec![];
    let mut rest = &lines[..];
    while let Some(root) = rest.first().and_then(|l| l.strip_prefix("tree ")) {
        let end = rest[1..].iter().position(|l| l.starts_with("tree ")).map_or(rest.len(), |n| n + 1);
        let (want, got) = (&rest[1..end], entries(Path::new(root)));
        for i in 0..want.len().max(got.len()) {
            found.extend(super::different(root, want.get(i).unwrap_or(&"(nothing)"), got.get(i).map_or("(nothing)", String::as_str)));
        }
        rest = &rest[end..];
    }
    found
}

// Keep the field order from RecordFile's Serialize impl, but move the front matter
// into its slot instead of rebuilding the entire YAML object through Serde.
fn record_value(record: Arc<RecordFile>) -> Value {
    let mut record = Arc::unwrap_or_clone(record);
    let data = record.data.take();
    let mut value = json!(record);
    *value.get_mut("data").unwrap() = data;
    value
}

fn entries(root: &Path) -> Vec<String> {
    let mut out = vec![];
    let h = |v: &Value| sha256(js::stringify(v));
    let error = |k: &str, e: String| format!("{k} error {}", e.split(": ").take_while(|p| *p != "invalid YAML").collect::<Vec<_>>().join(": ") + if e.contains("invalid YAML") { ": invalid YAML" } else { "" });
    match loader::load_repo(root) {
        Err(e) => out.push(error("repo", e)),
        Ok(mut repo) => {
            // Serialize one record at a time on the workers. The empty lists keep their
            // places in Serde's field order; indexed parallel iterators keep record order.
            out.par_extend(take(&mut repo.findings).into_par_iter().map(|b| {
                format!("finding {} {} {}", b.dir, h(&json!(b)), finding_content_hash(&b))
            }));
            let mut lists = HashMap::from([
                ("pins", take(&mut repo.pins)), ("tasks", take(&mut repo.tasks)),
                ("reviews", take(&mut repo.reviews)), ("decisions", take(&mut repo.decisions)),
                ("leads", take(&mut repo.leads)), ("graveyard", take(&mut repo.graveyard)),
                ("nodes", take(&mut repo.nodes)), ("coverage", take(&mut repo.coverage)),
                ("people", take(&mut repo.people)),
            ]);
            let Value::Object(all) = json!(repo) else { unreachable!() };
            for (k, v) in all {
                if k == "findings" { continue }
                let record = |r: &Value| format!("{k} {} {}", r["path"].as_str().unwrap(), h(r));
                if let Some(records) = lists.remove(k.as_str()) {
                    out.push(format!("{k} {}", records.len()));
                    out.par_extend(records.into_par_iter().map(|r| record(&record_value(r))));
                } else if let Value::Array(records) = v {
                    out.push(format!("{k} {}", records.len()));
                    out.par_extend(records.par_iter().map(record));
                } else {
                    out.push(format!("{k} {}", h(&if k == "governance" { sorted(v) } else { v })));
                }
            }
            assert!(lists.is_empty(), "record lists missing from serialized repo: {:?}", lists.keys());
        }
    }
    match loader::load_governance(root) {
        Ok(g) => out.push(format!("governance {}", h(&sorted(json!(g))))),
        Err(e) => out.push(error("governance", e)),
    }
    if root.join("policy").is_dir() {
        match loader::load_policy(root) {
            Ok(p) => out.extend(p.0.as_object().unwrap().iter().map(|(k, v)| format!("policy {k} {}", h(v)))),
            Err(e) => out.push(error("policy", e)),
        }
    }
    out
}

fn sorted(mut v: Value) -> Value {
    v.sort_all_objects();
    v
}
