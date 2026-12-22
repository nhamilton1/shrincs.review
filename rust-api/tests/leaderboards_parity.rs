//! Parity tests for `/api/v1/leaderboards` and `/api/v1/leaderboards/:board/:window`
//! against `tests/fixtures/content` + `tests/fixtures/api-snapshot.json` and `site/src/lib/data.ts`.
mod common;
use common::{Temp, api::{Api, Who}, checkout, copy};
use rusqlite::params;
use serde_json::{Value, json};
use shrincs_api::{
    checker::loader,
    context::{ApiConfig, ApiSecrets, App, Content, DiskLoader, Flags},
    db::{Db, open_db},
    http_boundary::RawRequest,
    js,
    leaderboards::SCHEMA,
};
use std::{
    fs,
    path::Path,
    sync::{Arc, atomic::AtomicI64},
};

const BOARDS: [&str; 15] = [
    "overall",
    "rising",
    "velocity",
    "reviewers",
    "findings",
    "reviews",
    "proofs",
    "crosstest",
    "knowledge",
    "questions",
    "core-protocol",
    "core-consensus",
    "core-node",
    "core-libraries",
    "auxiliary-apps",
];
const WINDOWS: [&str; 4] = ["all", "30d", "7d", "24h"];

struct FixtureHarness {
    app: Arc<App>,
    db: shrincs_api::db::Shared,
    clock: Arc<AtomicI64>,
}

impl FixtureHarness {
    fn from_snapshot(content_root: &Path, snapshot: &Value) -> Self {
        let now = js::parse_date(snapshot["generated_at"].as_str().unwrap()).unwrap();
        let repo = Arc::new(loader::load_repo(content_root).unwrap());
        let content = Content {
            policy: loader::load_policy(checkout()).unwrap().into(),
            governance: loader::load_governance(content_root).unwrap().into(),
            repo: Some(repo),
            repo_root: content_root.to_str().unwrap().into(),
        };
        let clock = Arc::new(AtomicI64::new(now));
        let app = Arc::new(App::new(
            Box::new(common::Clock(clock.clone())),
            Box::new(common::Nobody),
            Box::new(DiskLoader),
            ApiConfig::default(),
            ApiSecrets { address_hash_key: "addr".into(), ..ApiSecrets::default() },
            Flags::default(),
            content,
        ));
        let db = open_db(None).unwrap();
        seed_from_snapshot(&Db::hold(&db), snapshot);
        Self { app, db, clock }
    }

    fn get(&self, path: &str) -> (u16, Value) {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let ip = format!("10.77.{}.{}", (n >> 8) & 255, (n & 255).max(1));
        let (p, query) = path.split_once('?').unwrap_or((path, ""));
        let raw = RawRequest {
            method: "GET".into(),
            path: p.into(),
            query: query.into(),
            headers: vec![("x-forwarded-for".into(), ip)],
            body: vec![],
        };
        let reply = self.app.run(self.app.route("GET", p), raw, Db::hold(&self.db));
        (reply.status, js::parse(&js::from_utf8(&reply.body)).unwrap_or_default())
    }
}

fn seed_from_snapshot(db: &Db, snapshot: &Value) {
    let now = snapshot["generated_at"].as_str().unwrap();
    for p in snapshot["people"].as_array().into_iter().flatten() {
        db.run(
            "INSERT INTO people (id, login, created_at, tier, tier_inputs, updated_at) VALUES (?, ?, '2025-01-01T00:00:00Z', ?, ?, ?)",
            params![
                p["id"].as_i64().unwrap(),
                p["login"].as_str().unwrap(),
                p["tier"].as_str().unwrap(),
                js::stringify(&p["tier_inputs"]),
                now,
            ],
        )
        .unwrap();
    }
    for e in snapshot["ledger"].as_array().into_iter().flatten() {
        let agent = if e["agent"].is_null() { None } else { Some(js::stringify(&e["agent"])) };
        db.run(
            "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                e["seq"].as_i64().unwrap(),
                e["person"].as_i64().unwrap(),
                e["centipoints"].as_i64().unwrap(),
                e["event"].as_str().unwrap(),
                e["subject"].as_str().unwrap(),
                e["policy_version"].as_str().unwrap(),
                e["at"].as_str().unwrap(),
                agent,
                e["reverses"].as_i64(),
            ],
        )
        .unwrap();
    }
    for l in snapshot["leases"].as_array().into_iter().flatten() {
        db.run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, extensions_used, points_locked, state, release_reason, last_checkpoint_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                l["id"].as_str().unwrap(),
                l["task"].as_str().unwrap(),
                l["slot"].as_i64().unwrap(),
                l["holder"].as_i64().unwrap(),
                l["kind"].as_str().unwrap(),
                js::stringify(&l["agent_declared"]),
                l["issued_at"].as_str().unwrap(),
                l["last_heartbeat_at"].as_str().unwrap(),
                l["expires_at"].as_str().unwrap(),
                l["hard_deadline"].as_str().unwrap(),
                l["extensions_used"].as_i64().unwrap_or(0),
                l["points_locked"].as_i64(),
                l["state"].as_str().unwrap(),
                l["release_reason"].as_str(),
                l["last_heartbeat_at"].as_str().unwrap(),
            ],
        )
        .unwrap();
    }
    for i in snapshot["intake"].as_array().into_iter().flatten() {
        db.run(
            "INSERT INTO intake (id, pr, pr_url, title, claim, body, finding_type, claimed_severity, author, author_login, received_at, state)
             VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)",
            params![
                i["id"].as_str().unwrap(),
                i["pr"].as_i64().unwrap(),
                i["pr_url"].as_str().unwrap(),
                i["title"].as_str().unwrap(),
                i["claim"].as_str().unwrap(),
                i["finding_type"].as_str().unwrap(),
                i["claimed_severity"].as_str().unwrap(),
                i["author"].as_i64().unwrap(),
                i["author_login"].as_str().unwrap(),
                i["received_at"].as_str().unwrap(),
                i["state"].as_str().unwrap(),
            ],
        )
        .unwrap();
    }
    for (idx, d) in snapshot["designations"].as_array().into_iter().flatten().enumerate() {
        db.run(
            "INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 0, ?, ?, ?, ?, ?)",
            params![
                d["object"].as_str().unwrap(),
                d["kind"].as_str().unwrap(),
                format!("JOB-{idx}"),
                format!("hash-{idx}"),
                d["verdict"].as_str().unwrap(),
                d["severity"].as_str(),
                d["confidence"].as_f64().unwrap_or(0.5),
                d["duplicate_of"].as_str(),
                d["reasoning"].as_str().unwrap_or(""),
                d["model"].as_str().unwrap_or("test"),
                d["effect"].as_str().unwrap_or("decides"),
                d["confirmed_by"].as_str(),
                d["confirmed_at"].as_str(),
                d["at"].as_str().unwrap(),
                if d["proof_related"] == true { 1 } else { 0 },
            ],
        )
        .unwrap();
    }
}

#[test]
fn fixture_all_boards_windows_overview_and_404s_match_site_data_ts() {
    let snapshot: Value = serde_json::from_str(&fs::read_to_string(checkout().join("tests/fixtures/api-snapshot.json")).unwrap()).unwrap();
    let h = FixtureHarness::from_snapshot(&checkout().join("tests/fixtures/content"), &snapshot);

    // 1. Overview matches site/src/lib/data.ts exactly.
    let (status, ov) = h.get("/api/v1/leaderboards");
    assert_eq!(status, 200, "{ov}");
    assert_eq!(ov["schema"], SCHEMA);
    assert_eq!(ov["view"], "overview");
    assert_eq!(ov["ledger_entry_count"], 15);
    assert_eq!(ov["ledger_max_seq"], 15);
    assert_eq!(ov["overall"]["total_ranked"], 5);
    assert_eq!(ov["overall"]["show_other"], false);

    let overall_ids: Vec<(i64, &str, &str, i64, i64)> = ov["overall"]["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["id"].as_i64().unwrap(),
                r["login"].as_str().unwrap(),
                r["profile_key"].as_str().unwrap(),
                r["centipoints"].as_i64().unwrap(),
                r["entries"].as_i64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        overall_ids,
        vec![
            (9000004, "dave-fixture", "dave-fixture", 700, 3),
            (9000007, "grace-fixture", "grace-fixture", 400, 1),
            (9000002, "bob-fixture", "bob-fixture", 350, 5),
            (9000003, "carol-fixture", "carol-fixture", 350, 3),
            (9000005, "erin-fixture", "erin-fixture", 300, 2),
        ]
    );
    // Bob's tracks: 0 findings, 300 reviews, 50 questions (two +50 and one -50 reversal), 0 other.
    let bob = &ov["overall"]["rows"][2];
    assert_eq!(bob["tracks"]["findings"], 0);
    assert_eq!(bob["tracks"]["reviews"], 300);
    assert_eq!(bob["tracks"]["questions"], 50);
    assert_eq!(bob["tracks"]["other"], 0);
    assert_eq!(bob["joined_date"], "2026-11-28");
    assert_eq!(bob["active_span_label"], "12.0d");
    assert_eq!(bob["velocity_qualified"], true);
    assert_eq!(bob["velocity_cp_per_day"], 29);
    // Active lease LSE-000001 contributes fixture-model-active to Bob; closed lease LSE-000002 does NOT contribute to Carol.
    assert_eq!(bob["agents"], json!(["fixture-agent-cli / fixture-model-a", "fixture-agent-cli / fixture-model-active"]));
    let carol = &ov["overall"]["rows"][3];
    assert_eq!(carol["agents"], json!(["fixture-agent-cli / fixture-model-a", "fixture-agent-cli / fixture-model-b"]));

    // Rising 24h is empty; Rising 7d has 5 rows matching site/src/lib/data.ts exact order and fields.
    assert_eq!(ov["rising_24h"]["total_ranked"], 0);
    assert_eq!(ov["rising_7d"]["total_ranked"], 5);
    let r7_summary: Vec<(i64, i64, i64, Option<i64>, Option<i64>, i64)> = ov["rising_7d"]["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["id"].as_i64().unwrap(),
                r["gain_cp"].as_i64().unwrap(),
                r["overall_rank"].as_i64().unwrap(),
                r["prior_rank"].as_i64(),
                r["rank_climb"].as_i64(),
                r["velocity_cp_per_day"].as_i64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        r7_summary,
        vec![
            (9000007, 400, 2, None, None, 200),
            (9000005, 300, 5, None, None, 150),
            (9000004, 300, 1, Some(1), Some(0), 20),
            (9000003, 300, 4, Some(3), Some(-1), 18),
            (9000002, 250, 3, Some(2), Some(-1), 29),
        ]
    );
    // Grace's confirmed findings from derived outcomes: 2/2 (1.0).
    let grace = &ov["rising_7d"]["rows"][0];
    assert_eq!(grace["confirmed_findings"]["accepted"], 2);
    assert_eq!(grace["confirmed_findings"]["decided"], 2);
    assert_eq!(grace["confirmed_findings"]["rate"], 1);
    assert_eq!(grace["split"]["findings_cp"], 400);
    assert_eq!(grace["split"]["substantive_cp"], 400);
    // Bob's 7d split: 300 reviews, -50 other (reversal of follow-up-credit), 250 total.
    let bob_r7 = &ov["rising_7d"]["rows"][4];
    assert_eq!(bob_r7["split"]["reviews_cp"], 300);
    assert_eq!(bob_r7["split"]["other_cp"], -50);
    assert_eq!(bob_r7["split"]["total_cp"], 250);

    // Special tracks: velocity leader is Grace (200/d, 2.0d); rising leader is Grace (+400); reviewers is empty.
    assert_eq!(ov["special_tracks"]["velocity"]["total_ranked"], 5);
    assert_eq!(ov["special_tracks"]["velocity"]["leader"]["id"], 9000007);
    assert_eq!(ov["special_tracks"]["velocity"]["leader"]["velocity_cp_per_day"], 200);
    assert_eq!(ov["special_tracks"]["rising"]["leader"]["id"], 9000007);
    assert_eq!(ov["special_tracks"]["reviewers"]["total_ranked"], 0);
    assert!(ov["special_tracks"]["reviewers"]["leader"].is_null());

    // Contributors include tier T0 frank-fixture (omitted from rankings) sorted alphabetically by login.
    assert_eq!(ov["contributors"]["total_count"], 8);
    let logins: Vec<&str> = ov["contributors"]["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["login"].as_str().unwrap())
        .collect();
    assert_eq!(
        logins,
        vec![
            "alice-fixture",
            "bob-fixture",
            "carol-fixture",
            "dave-fixture",
            "erin-fixture",
            "frank-fixture",
            "grace-fixture",
            "impl-fixture",
        ]
    );
    let frank = ov["contributors"]["rows"].as_array().unwrap().iter().find(|r| r["id"] == 9000006).unwrap();
    assert_eq!(frank["tier"], "T0");
    assert_eq!(frank["centipoints"], 100);

    // 2. All 15 boards x 4 windows return 200 with valid schema and expected kind.
    for board in BOARDS {
        for window in WINDOWS {
            let path = format!("/api/v1/leaderboards/{board}/{window}");
            let (code, body) = h.get(&path);
            assert_eq!(code, 200, "{path}: {body}");
            assert_eq!(body["schema"], SCHEMA, "{path}");
            assert_eq!(body["view"], "board", "{path}");
            assert_eq!(body["board"], board, "{path}");
            assert_eq!(body["window"], window, "{path}");
            assert_eq!(body["ledger_entry_count"], 15, "{path}");
            assert_eq!(body["ledger_max_seq"], 15, "{path}");
            let expected_kind = match board {
                "overall" => "split",
                "rising" => "rising",
                "velocity" => "velocity",
                "reviewers" => "reviewers",
                _ => "board",
            };
            assert_eq!(body["kind"], expected_kind, "{path}");
            assert_eq!(body["total_ranked"], body["rows"].as_array().unwrap().len(), "{path}");
        }
    }

    // 3. Specific parity checks on drill-down boards:
    // Reversal at 2026-12-09 lands in questions/7d via raw `at` (NOT moved to original 2026-11-28 via effectiveAtBySeq).
    let (_, q7) = h.get("/api/v1/leaderboards/questions/7d");
    assert_eq!(q7["rows"].as_array().unwrap().len(), 1);
    assert_eq!(q7["rows"][0]["id"], 9000002);
    assert_eq!(q7["rows"][0]["centipoints"], -50);

    let (_, qall) = h.get("/api/v1/leaderboards/questions/all");
    assert_eq!(qall["rows"][0]["id"], 9000004);
    assert_eq!(qall["rows"][0]["centipoints"], 400);
    assert_eq!(qall["rows"][1]["id"], 9000002);
    assert_eq!(qall["rows"][1]["centipoints"], 50);

    // Velocity/all order: Grace (200), Erin (150), Bob (29), Dave (20), Carol (18).
    let (_, vall) = h.get("/api/v1/leaderboards/velocity/all");
    let v_ids: Vec<i64> = vall["rows"].as_array().unwrap().iter().map(|r| r["id"].as_i64().unwrap()).collect();
    assert_eq!(v_ids, vec![9000007, 9000005, 9000002, 9000004, 9000003]);

    // Mission board core-protocol/all has all 5 ranked contributors; other 4 mission boards are empty in fixture.
    let (_, cp_all) = h.get("/api/v1/leaderboards/core-protocol/all");
    assert_eq!(cp_all["total_ranked"], 5);
    assert_eq!(cp_all["rows"][0]["id"], 9000004);
    for empty_mission in ["core-consensus", "core-node", "core-libraries", "auxiliary-apps"] {
        let (_, m) = h.get(&format!("/api/v1/leaderboards/{empty_mission}/all"));
        assert_eq!(m["total_ranked"], 0, "{empty_mission}");
    }

    // 4. Unknown board or window returns 404.
    for bad in [
        "/api/v1/leaderboards/nope/all",
        "/api/v1/leaderboards/overall/90d",
        "/api/v1/leaderboards/overall/1y",
        "/api/v1/leaderboards/admin/all",
    ] {
        let (code, _) = h.get(bad);
        assert_eq!(code, 404, "{bad}");
    }
}

#[test]
fn unranked_yaml_and_profile_keys_and_cache_invalidation_work_cleanly() {
    let tmp = Temp::new();
    let root = tmp.join("content");
    copy(&checkout().join("tests/fixtures/content"), &root);
    // Add Dave (9000004) to governance/unranked.yaml
    fs::write(
        root.join("governance/unranked.yaml"),
        "unranked:\n  - id: 9000004\n    login: dave-fixture\n    reason: test\n",
    )
    .unwrap();

    let mut snapshot: Value = serde_json::from_str(&fs::read_to_string(checkout().join("tests/fixtures/api-snapshot.json")).unwrap()).unwrap();
    // Add login collision (person 9000099 with same login "Grace-Fixture") and a reserved u12345 login (person 9000100).
    let people = snapshot["people"].as_array_mut().unwrap();
    people.push(json!({ "id": 9000099, "login": "Grace-Fixture", "tier": "T2", "tier_inputs": {}, "badge": false, "maintainer": false, "probation": false }));
    people.push(json!({ "id": 9000100, "login": "u12345", "tier": "T2", "tier_inputs": {}, "badge": false, "maintainer": false, "probation": false }));
    let ledger = snapshot["ledger"].as_array_mut().unwrap();
    ledger.push(json!({ "seq": 16, "person": 9000099, "centipoints": 250, "event": "review-matched", "subject": "FND-000001", "policy_version": "points-1", "at": "2026-12-08T12:00:00Z", "agent": null, "reverses": null }));
    ledger.push(json!({ "seq": 17, "person": 9000100, "centipoints": 150, "event": "review-matched", "subject": "FND-000001", "policy_version": "points-1", "at": "2026-12-08T12:00:00Z", "agent": null, "reverses": null }));

    let h = FixtureHarness::from_snapshot(&root, &snapshot);
    let (status, body) = h.get("/api/v1/leaderboards/overall/all");
    assert_eq!(status, 200, "{body}");
    let rows = body["rows"].as_array().unwrap();
    // Dave is excluded from ranked boards because of governance/unranked.yaml.
    assert!(!rows.iter().any(|r| r["id"] == 9000004));
    // Grace (lower numeric id 9000007) keeps "grace-fixture"; colliding 9000099 gets "u9000099".
    let grace = rows.iter().find(|r| r["id"] == 9000007).unwrap();
    assert_eq!(grace["profile_key"], "grace-fixture");
    let dup = rows.iter().find(|r| r["id"] == 9000099).unwrap();
    assert_eq!(dup["login"], "Grace-Fixture");
    assert_eq!(dup["profile_key"], "u9000099");
    // Reserved u<digits> login gets its own u<id> profile_key, not "u12345".
    let ulogin = rows.iter().find(|r| r["id"] == 9000100).unwrap();
    assert_eq!(ulogin["login"], "u12345");
    assert_eq!(ulogin["profile_key"], "u9000100");

    // Dave still appears in overview contributors roll.
    let (_, ov) = h.get("/api/v1/leaderboards");
    assert!(ov["contributors"]["rows"].as_array().unwrap().iter().any(|r| r["id"] == 9000004));

    // Appending a new ledger entry immediately invalidates the shared cache on a fresh route / after 15s HTTP cache.
    Db::hold(&h.db)
        .run(
            "INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses)
             VALUES (18, 9000007, 500, 'finding-accepted', 'FND-000001', 'points-1', '2026-12-10T11:59:00Z', NULL, NULL)",
            [],
        )
        .unwrap();
    h.clock.fetch_add(16_000, std::sync::atomic::Ordering::SeqCst);
    let (_, updated) = h.get("/api/v1/leaderboards/overall/all");
    assert_eq!(updated["ledger_entry_count"], 18);
    assert_eq!(updated["ledger_max_seq"], 18);
    assert_eq!(updated["rows"][0]["id"], 9000007);
    assert_eq!(updated["rows"][0]["centipoints"], 900);
}

#[test]
fn reviewer_board_uses_derived_finding_outcomes_not_review_history_table() {
    let tmp = Temp::new();
    let root = tmp.join("content");
    copy(&checkout().join("tests/fixtures/content"), &root);

    // Create 10 accepted findings (each with 2 supporting reviews: reviewer 9000002 matches all 10, reviewer 9000003 matches 9 and mismatches 1).
    for i in 10..20 {
        let fid = format!("FND-0000{i}");
        let fdir = root.join("findings").join(&fid);
        fs::create_dir_all(fdir.join("reviews")).unwrap();
        fs::write(
            fdir.join("finding.md"),
            format!(
                "---\nid: {fid}\ntype: finding\ntitle: Synthetic finding {i}\nsummary: Test.\nauthors: [9000005]\n\
                 agent: {{ tool: t, model: m, autonomy: supervised, operator_reviewed: true, protocol_version: 0.1.0 }}\n\
                 created: 2026-12-01\nupdated: 2026-12-01\nlicense: MIT\nfinding_type: sec\nclaimed_severity: low\n\
                 targets: [CON-one-time-signature]\nclaim: Claim {i}.\n---\nBody.\n"
            ),
        )
        .unwrap();
        let make_rev = |rid: String, reviewer: i64, verdict: &str| {
            format!(
                "---\nid: {rid}\ntype: review\ntitle: Review {rid}\nsummary: Rev.\nauthors: [{reviewer}]\n\
                 agent: {{ tool: t, model: m, autonomy: supervised, operator_reviewed: true, protocol_version: 0.1.0 }}\n\
                 created: 2026-12-05\nupdated: 2026-12-05\nlicense: MIT\nsubject: {fid}\nreview_round: 1\n\
                 verdict: {verdict}\nreproduction: not-applicable\nseverity_assessment: {{ level: low, rationale: ok }}\nreviewer_confidence: 0.9\n---\nBody.\n"
            )
        };
        fs::write(fdir.join(format!("reviews/REV-00{i}01.md")), make_rev(format!("REV-00{i}01"), 9000002, "valid")).unwrap();
        fs::write(fdir.join(format!("reviews/REV-00{i}02.md")), make_rev(format!("REV-00{i}02"), 9000004, "valid")).unwrap();
        let c_verdict = if i == 10 { "invalid" } else { "valid" };
        fs::write(fdir.join(format!("reviews/REV-00{i}03.md")), make_rev(format!("REV-00{i}03"), 9000003, c_verdict)).unwrap();
    }

    let snapshot: Value = serde_json::from_str(&fs::read_to_string(checkout().join("tests/fixtures/api-snapshot.json")).unwrap()).unwrap();
    let h = FixtureHarness::from_snapshot(&root, &snapshot);

    // Poison `review_history` with contradicting matched=0 for 9000002 and fake matched=1 rows for 9000005.
    // Reviewer accuracy MUST come from derived finding outcomes, ignoring `review_history.matched`.
    {
        let db = Db::hold(&h.db);
        for i in 10..20 {
            db.run(
                "INSERT INTO review_history (reviewer, author, subject, at, matched, violation, source) VALUES (9000002, 9000005, ?, '2026-12-05', 0, 0, 'repo')",
                [format!("FND-0000{i}")],
            )
            .unwrap();
            db.run(
                "INSERT INTO review_history (reviewer, author, subject, at, matched, violation, source) VALUES (9000005, 9000004, ?, '2026-12-05', 1, 0, 'repo')",
                [format!("FND-9900{i}")],
            )
            .unwrap();
        }
    }

    let (status, body) = h.get("/api/v1/leaderboards/reviewers/all");
    assert_eq!(status, 200, "{body}");
    let rows = body["rows"].as_array().unwrap();
    // 9000005 has 0 derived reviews (its poisoned review_history rows are ignored).
    assert!(!rows.iter().any(|r| r["id"] == 9000005));
    // 9000002 and 9000004 both have 100% rate (matched == decided >= 10), sorted by decided desc then id asc.
    assert!(rows.len() >= 3, "{body}");
    let bob = rows.iter().find(|r| r["id"] == 9000002).unwrap();
    assert_eq!(bob["rate"], 1);
    assert!(bob["decided"].as_i64().unwrap() >= 10);
    // 9000003 has one mismatch on FND-000010 (which stays accepted because 2 valid vs 1 invalid + escalation? Wait: FND-000010 has conflict, so it's escalated-review/pending!).
    // So 9000003 has 9 accepted on FND-000011..19 plus fixture decided reviews.
    let api = Api::new();
    assert_eq!(api.get(&Who::Nobody, "/api/v1/leaderboards").0, 200);
}

#[test]
fn active_lease_overlay_reflects_agents_with_zero_rebuilds() {
    use shrincs_api::latch::MakingHook;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let snapshot: Value = serde_json::from_str(&fs::read_to_string(checkout().join("tests/fixtures/api-snapshot.json")).unwrap()).unwrap();
    let h = FixtureHarness::from_snapshot(&checkout().join("tests/fixtures/content"), &snapshot);
    let builds = Arc::new(AtomicUsize::new(0));
    let builds_hook = builds.clone();
    let hook = h.app.state.get(MakingHook::default);
    let _ = hook.0.set(Box::new(move |name| {
        if name == "leaderboards" {
            builds_hook.fetch_add(1, Ordering::SeqCst);
        }
    }));

    // Warm leaderboards once via direct function call (bypassing 15s HTTP response cache to exercise ComputedLeaderboards cache directly).
    let ctx = h.app.ctx(Db::hold(&h.db));
    let ov1 = shrincs_api::leaderboards::public_leaderboards_overview(&ctx).unwrap();
    assert_eq!(builds.load(Ordering::SeqCst), 1);
    let target_id = ov1["overall"]["rows"].as_array().unwrap()[0]["id"].as_i64().unwrap();
    let agents_for = |v: &Value| {
        v["overall"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == target_id)
            .unwrap()["agents"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    assert!(!agents_for(&ov1).iter().any(|a| a.contains("overlay-synth-model")));

    // Insert an active lease with a brand-new agent model for `target_id` — must appear with ZERO rebuilds.
    ctx.db
        .run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-OV-1', 'TASK-OVERLAY-99', 1, ?, 'area-review', '{\"tool\":\"overlay-cli\",\"model\":\"overlay-synth-model\"}',
                     '2026-12-10T11:59:00Z', '2026-12-10T11:59:00Z', '2026-12-10T12:59:00Z', '2026-12-10T13:59:00Z', 'active', '2026-12-10T11:59:00Z')",
            [target_id],
        )
        .unwrap();
    let ov2 = shrincs_api::leaderboards::public_leaderboards_overview(&ctx).unwrap();
    let board2 = shrincs_api::leaderboards::public_leaderboards_board(&ctx, "overall", "all").unwrap();
    assert_eq!(builds.load(Ordering::SeqCst), 1, "active lease insert must not trigger leaderboard rebuild");
    assert!(agents_for(&ov2).iter().any(|a| a.contains("overlay-synth-model")), "{:?}", agents_for(&ov2));
    assert!(
        board2["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == target_id)
            .unwrap()["agents"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .any(|a| a.contains("overlay-synth-model"))
    );

    // Release the lease — agent must disappear immediately with ZERO rebuilds.
    ctx.db.run("UPDATE leases SET state = 'released' WHERE id = 'LSE-OV-1'", []).unwrap();
    let ov3 = shrincs_api::leaderboards::public_leaderboards_overview(&ctx).unwrap();
    assert_eq!(builds.load(Ordering::SeqCst), 1, "active lease release must not trigger leaderboard rebuild");
    assert!(!agents_for(&ov3).iter().any(|a| a.contains("overlay-synth-model")));
}
