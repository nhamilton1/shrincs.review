//! Rust API parity & review-fix coverage for PR #51163 (Implementer Cockpit, 3-Lab Focus Symposium, Dossiers, Watch Feeds).
mod common;
use common::{Env, NOW, Temp, content_tree};
use serde_json::{Value, json};
use shrincs_api::{
    audit::AuditRow,
    checker::{
        frontmatter::parse_front_matter_marked,
        loader,
        pr::{BranchInfo, check_record_task_binding},
        schema::validate_marked_record,
    },
    db::{Db, open_db, params},
    implementers::{
        FOCUS_FAMILY_RELAXATION_HOURS, FOCUS_SYNTHESIS_PRIORITY, WatchFilter, WatchItem,
        merged_focus_lab_leases, paginate_watch_items, parse_watch_filter, propose_focus,
        reserve as reserve_implementer, respond as respond_implementer, watch_items,
    },
    issue_map::{CallerFilterInput, SearchOpenTasksOptions, check_task_claimability, search_open_tasks},
    js::iso,
    leases::{claim_task, lease_row, link_submission, next_task, reserve_task, work_packet},
    mcp::tools::{ToolCaller, call_tool, kind_for_path},
    ops::handle_event,
    snapshot::rebuild_from_audit,
    util::{Category, Error, Object},
};
use std::{fs, sync::atomic::Ordering};

fn obj(v: Value) -> Object {
    v.as_object().cloned().unwrap()
}

fn add_person(env: &Env, id: i64, login: &str, tier: &str) {
    Db::hold(&env.db)
        .run(
            "INSERT OR REPLACE INTO people (id, login, tier, tier_inputs, created_at, updated_at) VALUES (?, ?, ?, '{\"accepted_outputs\":5}', '2020-01-01T00:00:00.000Z', ?)",
            params![id, login, tier, iso(NOW)],
        )
        .unwrap();
}

fn make_implementer(env: &Env, id: i64, login: &str, scope: &[&str]) {
    add_person(env, id, login, "T2");
    let ctx = env.app.ctx(Db::hold(&env.db));
    reserve_implementer(&ctx, "maintainer:1", &obj(json!({ "person": id, "scope": scope, "note": "test" })), "test", "req-imp-res").unwrap();
    respond_implementer(&ctx, id, true, "req-imp-acc").unwrap();
}

fn agent_json(model: &str) -> Value {
    json!({
        "tool": "claude-code",
        "model": model,
        "autonomy": "supervised",
        "operator_reviewed": false,
        "protocol_version": "0.3.6",
    })
}

fn claim_body(task: &str, model: &str) -> Object {
    obj(json!({ "task": task, "agent": agent_json(model) }))
}

#[test]
fn dossier_schema_loader_task_binding_and_mcp_validation() {
    let valid_text = r#"---
id: DOS-IMN-000001
type: implementer-dossier
title: "Symposium synthesis for IMN-000001"
summary: "Cross-check of three independent lab analyses on counter restoration."
focus_entry: IMN-000001
sources: [FND-000001, GRV-000001]
targets: [SPC-sign]
baseline: R0
pins:
  - pin: PIN-R0-bip
    path: "spec/sign.md"
    lines: "1-20"
links:
  - type: about
    target: IMN-000001
authors: [42]
agent:
  tool: claude-code
  model: claude-opus-4-6
  autonomy: supervised
  operator_reviewed: false
  guardrail_encountered: false
  protocol_version: "0.3.6"
created: "2026-12-15"
updated: "2026-12-15"
license: MIT
task: TASK-000099
---

Synthesis body.
"#;

    let (data, _, marks) = parse_front_matter_marked(valid_text, "web/dossiers/DOS-IMN-000001.md").unwrap();
    let issues = validate_marked_record("implementer-dossier", "web/dossiers/DOS-IMN-000001.md", data.as_object().unwrap(), &marks);
    assert!(issues.is_empty(), "valid dossier should have no issues: {issues:?}");

    // Wrong directory triggers dossier.location.
    let bad_loc = validate_marked_record("implementer-dossier", "web/notes/DOS-IMN-000001.md", data.as_object().unwrap(), &marks);
    assert!(bad_loc.iter().any(|i| i.rule == "dossier.location"), "{bad_loc:?}");

    // Invalid focus_entry triggers dossier.focus-entry.
    let bad_focus_text = valid_text.replace("focus_entry: IMN-000001", "focus_entry: BAD-123");
    let (bf_data, _, bf_marks) = parse_front_matter_marked(&bad_focus_text, "web/dossiers/DOS-IMN-000001.md").unwrap();
    let bf_issues = validate_marked_record("implementer-dossier", "web/dossiers/DOS-IMN-000001.md", bf_data.as_object().unwrap(), &bf_marks);
    assert!(bf_issues.iter().any(|i| i.rule == "dossier.focus-entry"), "{bf_issues:?}");

    // Task binding requires `task` on web/dossiers/DOS-*.md and binds it to the claimed task.
    let branch = BranchInfo { kind: "task", task: Some("TASK-000099".into()), lease: None };
    assert!(check_record_task_binding(&branch, "web/dossiers/DOS-IMN-000001.md", &data).is_empty());
    let wrong_branch = BranchInfo { kind: "task", task: Some("TASK-000088".into()), lease: None };
    let wrong_issues = check_record_task_binding(&wrong_branch, "web/dossiers/DOS-IMN-000001.md", &data);
    assert!(!wrong_issues.is_empty(), "mismatched task should fail task binding");

    // Loader discovers web/dossiers/DOS-*.md into repo.nodes.
    let tmp = Temp::new();
    content_tree(&tmp.0, None);
    fs::create_dir_all(tmp.join("web/dossiers")).unwrap();
    fs::write(tmp.join("web/dossiers/DOS-IMN-000001.md"), valid_text).unwrap();
    let repo = loader::load_repo(&tmp.0).unwrap();
    assert!(repo.nodes.iter().any(|n| n.id() == "DOS-IMN-000001" && n.str("type") == Some("implementer-dossier")));

    // MCP kind_for_path and validate_draft accept dossier + `about` -> `IMN-000001`.
    assert_eq!(kind_for_path("web/dossiers/DOS-IMN-000001.md"), Some("implementer-dossier"));
    let env = Env::new();
    let ctx = env.app.ctx(Db::hold(&env.db));
    let out = call_tool(
        &ctx,
        "validate_draft",
        Some(&json!({ "path": "web/dossiers/DOS-IMN-000001.md", "content": valid_text })),
        &ToolCaller { person: None, request_id: None },
    )
    .unwrap();
    let parsed: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(parsed["ok"], true, "validate_draft should accept dossier with about->IMN link: {parsed}");
}

#[test]
fn watch_feed_unpaginated_default_filters_provisional_and_dossiers() {
    // 1. Default JSON pagination: omitted limit & cursor returns full list (> 50 items) without truncation.
    let f_json = parse_watch_filter(|_| None, false).unwrap();
    assert_eq!(f_json.limit, None);
    assert_eq!(f_json.cursor, None);
    let f_rss = parse_watch_filter(|_| None, true).unwrap();
    assert_eq!(f_rss.limit, Some(200));

    let synthetic_items: Vec<WatchItem> = (0..65)
        .map(|i| WatchItem {
            id: format!("FND-{i:06}"),
            kind: "finding".into(),
            title: format!("Item {i}"),
            link: format!("/findings/FND-{i:06}/"),
            at: format!("2026-12-15T00:{:02}:00.000Z", 59 - (i % 60)),
            subject: format!("FND-{i:06}"),
            state: Some("in-review".into()),
            provisional: None,
            severity: Some("high".into()),
            fix_status: Some("reported".into()),
            pins: Some(vec!["PIN-R1-spec".into()]),
        })
        .collect();
    let full = paginate_watch_items(synthetic_items.clone(), None, None).unwrap();
    assert_eq!(full.items.len(), 65);
    assert_eq!(full.total_matching, 65);
    assert_eq!(full.next_cursor, None);

    // Explicit limit paginates cleanly with cursor.
    let p1 = paginate_watch_items(synthetic_items.clone(), Some(20), None).unwrap();
    assert_eq!(p1.items.len(), 20);
    assert!(p1.next_cursor.is_some());
    let p2 = paginate_watch_items(synthetic_items.clone(), None, p1.next_cursor.as_deref()).unwrap();
    // When cursor is passed without limit, defaults to 50 (here 45 remaining).
    assert_eq!(p2.items.len(), 45);
    assert_eq!(p2.next_cursor, None);
    // As Buffer.from(cursor, "base64url"): padding, characters outside the alphabet and the other alphabet do no harm.
    let cursor = p1.next_cursor.as_deref().unwrap();
    for c in [format!("{cursor}=="), format!("{}\n!{}", &cursor[..10], &cursor[10..])] {
        assert_eq!(paginate_watch_items(synthetic_items.clone(), None, Some(&c)).unwrap().items.len(), 45, "{c}");
    }

    // 2. Provisional filter excludes decided findings, and kinds=dossier returns dossiers in scope.
    let tmp = Temp::new();
    content_tree(&tmp.0, None);
    fs::create_dir_all(tmp.join("web/dossiers")).unwrap();
    fs::write(
        tmp.join("web/dossiers/DOS-IMN-000001.md"),
        "---\nid: DOS-IMN-000001\ntype: implementer-dossier\ntitle: \"Dossier on spec\"\nfocus_entry: IMN-000001\ncreated: \"2026-12-15\"\nupdated: \"2026-12-15\"\nauthors: [42]\nsources: [FND-000001]\npins:\n  - pin: PIN-R1-spec\n    commit: \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"\n    path: \"spec/sign.md\"\n---\nBody.\n",
    )
    .unwrap();
    let repo = std::sync::Arc::new(loader::load_repo(&tmp.0).unwrap());
    let env = Env::new();
    {
        let mut c = env.app.content.write();
        c.repo = Some(repo.clone());
        c.repo_root = tmp.0.to_str().unwrap().into();
    }
    let ctx = env.app.ctx(Db::hold(&env.db));
    let scope = vec!["spec".to_owned()];

    let dossiers = watch_items(&ctx, &scope, &WatchFilter { kinds: Some(vec!["dossier".into()]), ..Default::default() }).unwrap();
    assert!(dossiers.iter().any(|i| i.id == "DOS-IMN-000001" && i.kind == "dossier"), "{:?}", dossiers.iter().map(|i| &i.id).collect::<Vec<_>>());

    // Any finding returned under state=provisional MUST be in a pending review state, never decided (accepted/refuted/etc.).
    let prov = watch_items(&ctx, &scope, &WatchFilter { states: Some(vec!["provisional".into()]), ..Default::default() }).unwrap();
    for item in &prov {
        if item.kind == "finding" {
            let st = item.state.as_deref().unwrap_or("");
            assert!(
                matches!(st, "in-review" | "contested" | "escalated-review" | "maintainer-decision" | "reopened"),
                "decided finding {} leaked into provisional filter with state {st}",
                item.id
            );
            assert_eq!(item.provisional, Some(true));
        }
    }
}

#[test]
fn symposium_focus_family_uniqueness_merge_gated_synthesis_self_exclusion_and_rebuild() {
    let env = Env::new();
    make_implementer(&env, 100, "asker", &["spec"]);
    for (id, login) in [(201, "lab1"), (202, "lab2"), (203, "lab3"), (204, "lab4"), (205, "synth")] {
        add_person(&env, id, login, "T2");
    }

    let focus_task_id: String;
    let entry_id: String;
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        let res = propose_focus(
            &ctx,
            100,
            &obj(json!({ "title": "Check WOTS+ parameter bounds", "question": "Does the WOTS+ chain bound match the reference implementation?", "scope": "spec" })),
            "req-focus-1",
        )
        .unwrap();
        focus_task_id = res["task"].as_str().unwrap().to_owned();
        entry_id = res["entry"]["id"].as_str().unwrap().to_owned();
        let slots: i64 = ctx.db.get("SELECT slots FROM tasks WHERE id = ?", [&focus_task_id]).unwrap().unwrap();
        assert_eq!(slots, 3, "focus symposium must open 3 lab slots");
    }

    // Lab 1 claims with claude-opus-4-6.
    let l1_id: String;
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        let c1 = claim_task(&ctx, 201, &claim_body(&focus_task_id, "claude-opus-4-6"), "req-c1").unwrap();
        l1_id = c1["lease"]["id"].as_str().unwrap().to_owned();

        // Lab 2 with same primary family (claude-sonnet-4-6) is refused within 4h relaxation window.
        let err = claim_task(&ctx, 202, &claim_body(&focus_task_id, "claude-sonnet-4-6"), "req-c2-dup").unwrap_err();
        assert!(matches!(err, Error::Api(ref a) if a.category == Category::NotEligible), "same primary family should be rejected as not-eligible: {err:?}");

        // Lab 2 succeeds with distinct primary family (gpt-5.4).
        let c2 = claim_task(&ctx, 202, &claim_body(&focus_task_id, "gpt-5.4"), "req-c2").unwrap();
        let l2_id = c2["lease"]["id"].as_str().unwrap().to_owned();

        // Lab 3 succeeds with distinct primary family (gemini-2.5-pro).
        let c3 = claim_task(&ctx, 203, &claim_body(&focus_task_id, "gemini-2.5-pro"), "req-c3").unwrap();
        let l3_id = c3["lease"]["id"].as_str().unwrap().to_owned();

        // All 3 labs open PRs and submit (`leases.state = 'fulfilled'`). Synthesis MUST NOT spawn yet!
        for (idx, (lid, pr, author, actor)) in [(&l1_id, 501, 201, "u201"), (&l2_id, 502, 202, "u202"), (&l3_id, 503, 203, "u203")].into_iter().enumerate() {
            handle_event(&ctx, &obj(json!({ "type": "pr.opened", "pr": pr, "author": author, "lease": lid })), &format!("req-open-{idx}")).unwrap();
            let l = lease_row(&ctx, lid).unwrap().unwrap();
            link_submission(&ctx, actor, &l, &obj(json!({ "pr": pr, "closing": true, "commit": format!("{:040x}", idx + 1) })), &format!("req-sub-{idx}")).unwrap();
        }
        assert_eq!(merged_focus_lab_leases(&ctx, &focus_task_id).unwrap().len(), 0);
        let synth_early: Option<String> = ctx.db.get("SELECT id FROM tasks WHERE subject = ?", [format!("{entry_id}#focus-synthesis")]).unwrap();
        assert!(synth_early.is_none(), "synthesis must not spawn before 3 PRs merge");
        let focus_state: String = ctx.db.get("SELECT base_state FROM tasks WHERE id = ?", [&focus_task_id]).unwrap().unwrap();
        assert_eq!(focus_state, "open");

        // Lab 3's PR fails and closes (sweeper releases its lease); Lab 4 can claim the reopened slot!
        handle_event(
            &ctx,
            &obj(json!({ "type": "pr.closed", "pr": 503, "merged": false, "lease_release": "time-exhausted", "reason": "ci-failed" })),
            "req-close-503",
        )
        .unwrap();

        // Advance clock past 4h relaxation window so Lab 4 can even use a repeated primary model family (claude-opus-4-6).
        env.clock.fetch_add((FOCUS_FAMILY_RELAXATION_HOURS as i64) * 3_600_000 + 1_000, Ordering::SeqCst);
        let c4 = claim_task(&ctx, 204, &claim_body(&focus_task_id, "claude-opus-4-6"), "req-c4").unwrap();
        let l4_id = c4["lease"]["id"].as_str().unwrap().to_owned();
        handle_event(&ctx, &obj(json!({ "type": "pr.opened", "pr": 504, "author": 204, "lease": &l4_id })), "req-open-4").unwrap();
        let l4 = lease_row(&ctx, &l4_id).unwrap().unwrap();
        link_submission(&ctx, "u204", &l4, &obj(json!({ "pr": 504, "closing": true, "commit": "0000000000000000000000000000000000000004" })), "req-sub-4").unwrap();

        // Merge PR 501 and PR 502: still only 2 merged, no synthesis yet.
        handle_event(&ctx, &obj(json!({ "type": "pr.merged", "pr": 501, "merged": true })), "req-m1").unwrap();
        handle_event(&ctx, &obj(json!({ "type": "pr.merged", "pr": 502, "merged": true })), "req-m2").unwrap();
        assert_eq!(merged_focus_lab_leases(&ctx, &focus_task_id).unwrap().len(), 2);
        assert!(ctx.db.get::<String>("SELECT id FROM tasks WHERE subject = ?", [format!("{entry_id}#focus-synthesis")]).unwrap().is_none());

        // Merge PR 504: 3rd merged lab triggers `#focus-synthesis` and retires `#focus`!
        handle_event(&ctx, &obj(json!({ "type": "pr.merged", "pr": 504, "merged": true })), "req-m4").unwrap();
        assert_eq!(merged_focus_lab_leases(&ctx, &focus_task_id).unwrap().len(), 3);
    }

    let synth_task_id: String;
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        let focus_state: String = ctx.db.get("SELECT base_state FROM tasks WHERE id = ?", [&focus_task_id]).unwrap().unwrap();
        assert_eq!(focus_state, "done");

        let (sid, slots, prio, parent): (String, i64, f64, Option<String>) = ctx
            .db
            .get("SELECT id, slots, priority, parent_task FROM tasks WHERE subject = ?", [format!("{entry_id}#focus-synthesis")])
            .unwrap()
            .expect("synthesis task must exist after 3rd merge");
        synth_task_id = sid;
        assert_eq!(slots, 1);
        assert_eq!(prio, FOCUS_SYNTHESIS_PRIORITY);
        assert_eq!(parent.as_deref(), Some(focus_task_id.as_str()));

        // Asker (100) AND all 3 merged lab holders (201, 202, 204) are blocked from claiming `#focus-synthesis`!
        for excluded in [100, 201, 202, 204] {
            let err = claim_task(&ctx, excluded, &claim_body(&synth_task_id, "deepseek-r1"), &format!("req-ex-{excluded}")).unwrap_err();
            assert!(
                matches!(err, Error::Api(ref a) if a.category == Category::NotEligible),
                "person {excluded} must be forbidden from claiming #focus-synthesis: {err:?}"
            );
        }

        // Independent 5th contributor (205) CAN claim `#focus-synthesis` and gets symposium metadata in work_packet.
        let cs = claim_task(&ctx, 205, &claim_body(&synth_task_id, "deepseek-r1"), "req-cs").unwrap();
        let ls = lease_row(&ctx, cs["lease"]["id"].as_str().unwrap()).unwrap().unwrap();
        let wp = work_packet(&ctx, &ls).unwrap();
        let symp = &wp["subject"]["symposium"];
        assert_eq!(symp["focus_entry"], entry_id);
        assert_eq!(symp["focus_task"], focus_task_id);
        assert_eq!(symp["output_path"], format!("web/dossiers/DOS-{entry_id}.md"));
        assert_eq!(symp["lab_deliverables"].as_array().unwrap().len(), 3);
    }

    // Verify rebuild_from_audit restores `#focus-synthesis` with the exact excluded subject_authors!
    let audit_rows: Vec<AuditRow> = Db::hold(&env.db).all("SELECT * FROM audit ORDER BY seq", []).unwrap();
    let fresh_db = open_db(None).unwrap();
    let fresh_ctx = env.app.ctx(Db::hold(&fresh_db));
    rebuild_from_audit(&fresh_ctx, &audit_rows).unwrap();
    let rebuilt_authors: String = fresh_ctx
        .db
        .get("SELECT subject_authors FROM tasks WHERE id = ?", [&synth_task_id])
        .unwrap()
        .expect("rebuilt synthesis task must exist");
    let parsed_authors: Vec<i64> = serde_json::from_str(&rebuilt_authors).unwrap();
    for excluded in [100, 201, 202, 204] {
        assert!(parsed_authors.contains(&excluded), "rebuilt subject_authors missing {excluded}: {parsed_authors:?}");
    }
}

#[test]
fn issue_map_keeps_open_focus_slots_visible_and_next_task_respects_reservations() {
    let env = Env::new();
    make_implementer(&env, 300, "imp300", &["spec"]);
    for (id, login) in [(301, "u301"), (302, "u302"), (303, "u303"), (304, "u304")] {
        add_person(&env, id, login, "T2");
    }

    let focus_task_id: String;
    {
        let ctx = env.app.ctx(Db::hold(&env.db));
        // Close non-focus open tasks so next_task focuses directly on our `#focus` task.
        ctx.db.run("UPDATE tasks SET base_state = 'done' WHERE base_state = 'open'", []).unwrap();
        let res = propose_focus(
            &ctx,
            300,
            &obj(json!({ "title": "Inspect hash domain separation", "question": "Are all hash domain separators disjoint across signing and verification?", "scope": "spec" })),
            "req-f-map",
        )
        .unwrap();
        focus_task_id = res["task"].as_str().unwrap().to_owned();
    }

    let ctx = env.app.ctx(Db::hold(&env.db));
    let caller_304 = CallerFilterInput { person: Some(304), model: Some("deepseek-r1".into()), ..Default::default() };

    // Slot 1 claimed by 301 and merged via PR 601: 2 slots remain open -> issue_map MUST keep it `available`!
    let c1 = claim_task(&ctx, 301, &claim_body(&focus_task_id, "claude-opus-4-6"), "req-m-c1").unwrap();
    let l1 = lease_row(&ctx, c1["lease"]["id"].as_str().unwrap()).unwrap().unwrap();
    handle_event(&ctx, &obj(json!({ "type": "pr.opened", "pr": 601, "author": 301, "lease": &l1.id })), "req-m-o1").unwrap();
    link_submission(&ctx, "u301", &l1, &obj(json!({ "pr": 601, "closing": true, "commit": "1111111111111111111111111111111111111111" })), "req-m-s1").unwrap();
    handle_event(&ctx, &obj(json!({ "type": "pr.merged", "pr": 601, "merged": true })), "req-m-m1").unwrap();

    let claimability_after_1 = check_task_claimability(&ctx, &focus_task_id, &caller_304, None).unwrap().unwrap();
    assert_eq!(claimability_after_1["claimable"], true, "2 open focus slots remain: {claimability_after_1}");
    assert_eq!(claimability_after_1["availability"], "available");

    let search_after_1 = search_open_tasks(
        &ctx,
        &SearchOpenTasksOptions {
            caller: caller_304.clone(),
            status: Some("available".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let open_ids: Vec<&str> = search_after_1["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["availability"] == "available")
        .filter_map(|t| t["id"].as_str())
        .collect();
    assert!(open_ids.contains(&focus_task_id.as_str()), "focus task must stay available in issue_map after slot 1 merges: {open_ids:?}");

    // Slot 2 claimed by 302 -> 1 open slot remains.
    claim_task(&ctx, 302, &claim_body(&focus_task_id, "gpt-5.4"), "req-m-c2").unwrap();
    let claimability_after_2 = check_task_claimability(&ctx, &focus_task_id, &caller_304, None).unwrap().unwrap();
    assert_eq!(claimability_after_2["claimable"], true, "1 open focus slot remains: {claimability_after_2}");

    // Slot 3 (the ONLY remaining open slot) is reserved by 303!
    reserve_task(&ctx, 303, &obj(json!({ "task": focus_task_id }))).unwrap();

    // Now for 304, `check_task_claimability` must report `reserved` / not claimable, AND `next_task` MUST NOT hand out the reserved slot!
    let claimability_reserved = check_task_claimability(&ctx, &focus_task_id, &caller_304, None).unwrap().unwrap();
    assert_eq!(claimability_reserved["claimable"], false, "all remaining slots reserved by 303: {claimability_reserved}");
    assert_eq!(claimability_reserved["availability"], "reserved");

    let next_for_304 = next_task(&ctx, 304, &obj(json!({ "agent": agent_json("deepseek-r1") })), "req-next-304");
    assert!(
        matches!(next_for_304, Err(Error::Api(ref a)) if a.category == Category::NoWork),
        "next_task must NEVER hand out a slot reserved by someone else: {next_for_304:?}"
    );

    // Meanwhile, 303 (the holder of the reservation) CAN confirm their reserved slot via claim_task!
    let claim_for_303 = claim_task(&ctx, 303, &claim_body(&focus_task_id, "gemini-2.5-pro"), "req-claim-303").unwrap();
    assert_eq!(claim_for_303["lease"]["task"], focus_task_id, "reserver must be able to claim their reserved slot: {claim_for_303}");
}
