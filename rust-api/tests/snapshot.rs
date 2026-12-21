//! The snapshot that the service writes as bytes is the one `build_snapshot` describes, whatever changed since the last build.
mod common;
use common::{Env, NOW, Temp};
use shrincs_api::{
    checker::{loader, policy::Policy}, context::App, db::{Db, Shared, open_db, open_reader}, js::{self, Utf8}, snapshot::{build_site_snapshot, build_snapshot}, snapshot_build::{Beside, Kept, build}, tasks::import_repo, util::Res,
};
use std::{io::Read, sync::{Arc, atomic::{AtomicBool, Ordering}}};

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
    fn one<'a, T: ?Sized>(&mut self, of: &[&'a T]) -> &'a T {
        of[self.below(of.len())]
    }
}

struct Setup {
    env: Env,
    _tmp: Temp,
    writer: Shared,
    reader: Shared,
    reference: Shared,
    beside: Beside,
}
impl Setup {
    fn new() -> Setup {
        let (env, tmp) = (Env::new(), Temp::new());
        let mut config = (**env.app.config.read()).clone();
        config.runner_fleet_mode = "live".into();
        *env.app.config.write() = config.into();
        let file = tmp.join("a.sqlite");
        let writer = open_db(Some(&file)).unwrap();
        let repo = env.app.content.read().repo.clone();
        import_repo(&env.app.ctx(Db::hold(&writer)), "startup", "system:import", repo, true).unwrap();
        let reader = || open_reader(&file).unwrap();
        Setup { reader: reader(), reference: reader(), beside: Beside((0..3).map(|_| reader()).collect()), env, _tmp: tmp, writer }
    }
    fn db(&self) -> Db {
        Db::hold(&self.writer)
    }
    fn now(&self) -> i64 {
        self.env.clock.load(Ordering::SeqCst)
    }
    /// The full and site texts, which the compressed forms give too.
    fn build(&self, app: &Arc<App>, beside: &Beside, kept: &mut Kept) -> Res<(Vec<u8>, Vec<u8>)> {
        let built = build(app, &|| Db::hold_reader(&self.reader), beside, kept, self.now(), &|| {})?;
        let verify = |body: &shrincs_api::snapshot_build::Body| {
            let mut text = vec![];
            flate2::read::GzDecoder::new(&*body.gzip).read_to_end(&mut text).unwrap();
            assert!(*body.raw() == *text, "the compressed text is another one");
            text
        };
        Ok((verify(&built.body), verify(&built.site)))
    }
    /// Compares the next build with one from nothing on one thread, and with the JSON value.
    fn check(&self, kept: &mut Kept, what: &str) {
        let app = &self.env.app;
        // No mutations until check returns. Use an independent reader for the reference
        // while the incremental and from-scratch builders run in their usual order.
        let ((next, next_site), (fresh, fresh_site), (value, site_value)) = std::thread::scope(|scope| {
            let reference = &self.reference;
            let now = self.now();
            let expected = scope.spawn(move || {
                let ctx = app.ctx(Db::hold_reader(reference)).deferring_throughput_audit(now);
                let full = js::stringify(&build_snapshot(&ctx, 500, false).unwrap()).into_utf8();
                let site = js::stringify(&build_site_snapshot(&ctx, 500, false).unwrap()).into_utf8();
                (full, site)
            });
            let next = self.build(app, &self.beside, kept).unwrap();
            let fresh = self.build(app, &Beside(vec![]), &mut Kept::default()).unwrap();
            (next, fresh, expected.join().unwrap())
        });
        same(&next, &value, what);
        same(&fresh, &value, &format!("{what}, from nothing"));
        same(&next_site, &site_value, &format!("{what} (site)"));
        same(&fresh_site, &site_value, &format!("{what} (site), from nothing"));
        let parsed_site: serde_json::Value = serde_json::from_slice(&next_site).unwrap();
        assert!(parsed_site.get("follow_ups").is_none());
    }
}
/// Each build draws its own boundaries for the envelopes.
fn same(a: &[u8], b: &[u8], what: &str) {
    let boundary = regex::bytes::Regex::new(r#"(UNTRUSTED_|"boundary":")[0-9a-f]{32}"#).unwrap();
    let (a, b) = (&*boundary.replace_all(a, &b"$1"[..]), &*boundary.replace_all(b, &b"$1"[..]));
    if a != b {
        let at = a.iter().zip(b).position(|(a, b)| a != b).unwrap_or(a.len().min(b.len()));
        let part = |x: &[u8]| String::from_utf8_lossy(&x[at.saturating_sub(200)..(at + 100).min(x.len())]).into_owned();
        panic!("{what}: at {at}\n{}\n{}", part(a), part(b));
    }
}

const TEXTS: [&str; 7] = ["plain", "with \"quotes\" and \\", "a line\nand \t another\u{1}", "Ünïcödé ✓ 🦀", "", "\u{2028}", "</script>"];
const AGENTS: [&str; 6] = [r#"{"tool":"cc","model":"a"}"#, r#"{ "model" : "Claude 5", "n": 1.50, "x": [1e3] }"#, "{}", "null", r#"{"model":"b","model":"c"}"#, ""];

/// Enough rows for several blocks of each large section.
fn fill(s: &Setup) {
    let db = s.db();
    let iso = |days: f64| js::iso(NOW - (days * 86_400_000.0) as i64);
    db.tx(|| {
        for i in 0..60 {
            db.run("INSERT INTO people (id, login, created_at, tier, updated_at) VALUES (?, ?, '', ?, '')", shrincs_api::db::params![1000 + i, format!("login-{i}"), ["T0", "T1", "T2"][i as usize % 3]])?;
        }
        for i in 0..4000_i64 {
            let id = format!("TASK-8{i:05}");
            db.run("INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, synthetic, subject, available_at, imported_at, targets, priority) VALUES (?, 'lead-research', ?, '', ?, 'T0', ?, '', ?, ?, ?, '2026-01-01T00:00:00.000Z', '', ?, ?)",
                shrincs_api::db::params![id, TEXTS[i as usize % 7], ["general", "lean"][i as usize % 2], i % 4, ["open", "done", "retired"][i as usize % 3], i % 2, format!("S-{i}"), ["[]", r#"["SPC-1", "x"]"#, "\"text\""][i as usize % 3], i % 3])?;
            let (state, ended) = match i % 4 { 0 => ("active", None), 1 => ("released", Some(iso(i as f64 / 250.0))), 2 => ("fulfilled", Some(iso(i as f64 / 400.0))), _ => ("expired", Some(iso(1.0))) };
            db.run("INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at, public_reason, points_locked) VALUES (?, ?, 1, ?, 'lead-research', ?, ?, '', ?, ?, ?, ?, ?, '', ?, ?)",
                shrincs_api::db::params![format!("LSE-8{i:05}"), id, 1000 + i % 70, AGENTS[i as usize % 5], iso(8.0), iso(-0.1), iso(-1.0), state, (state == "released").then_some(["guardrail", "blocked-tool", "other"][i as usize / 4 % 3]), ended, (i % 9 == 0).then_some(TEXTS[i as usize % 7]), (i % 5 > 0).then_some(i as f64 * 0.5)])?;
            for k in 0..i % 3 {
                db.run("INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES (?, ?, 'FND', 1000, '')", shrincs_api::db::params![format!("FND-{}{i:05}", 9 - k), format!("LSE-8{i:05}")])?;
                // At the same time, and not in the order of their numbers.
                db.run("INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at, finding_id) VALUES (?, ?, ?, '', '', ?, ?, ?)", shrincs_api::db::params![format!("LSE-8{i:05}"), 90_000 + (i * 7919) % 5000 * 3 + k, format!("https://x/{i}/{k}"), k, iso((i % 2) as f64), (i % 5 == 0).then_some("FND-1")])?;
                // One that the gate never recorded.
                if i % 11 == 0 { continue }
                db.run("INSERT OR IGNORE INTO prs (pr, author, state, lease, updated_at, failing_since) VALUES (?, ?, ?, ?, ?, ?)", shrincs_api::db::params![90_000 + (i * 7919) % 5000 * 3 + k, 1000 + (i + i % 2) % 70, ["open", "merged", "closed"][(i / 2 + k) as usize % 3], (i % 4 > 0).then(|| format!("LSE-8{:05}", i + i % 3)), iso((i % 5) as f64 * 0.4), (i % 10 == 0).then_some("2026-01-01")])?;
            }
        }
        // Two tasks with an answer in review, under a lease that was released: one of them is a lab of a focus symposium.
        for (n, subject) in [(1, "IMN-000001#focus"), (2, "IMN-000002#other")] {
            let (task, lease) = (format!("TASK-70000{n}"), format!("LSE-6{n:05}"));
            db.run("INSERT INTO tasks (id, kind, title, scope, skill_track, min_tier, slots, points_basis, base_state, synthetic, subject, available_at, imported_at, priority) VALUES (?, 'lead-research', ?, '', 'general', 'T0', 3, '', 'open', 1, ?, '2026-01-01T00:00:00.000Z', '', 99)",
                shrincs_api::db::params![task, format!("Lab {n}"), subject])?;
            db.run("INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, release_reason, ended_at, last_checkpoint_at) VALUES (?, ?, 1, 1001, 'lead-research', '{}', ?, '', ?, ?, 'released', 'submitted', ?, '')",
                shrincs_api::db::params![lease, task, iso(1.0), iso(0.5), iso(0.5), iso(0.5)])?;
            db.run("INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (?, 1001, 'open', ?, ?)", shrincs_api::db::params![10 + n, lease, iso(0.5)])?;
        }
        // Designations that a run of the tests can settle, and runs of every status.
        for i in 0..300_i64 {
            let object = format!("TVS-{i:04}");
            db.run("INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, citations, reasoning, model, cost_micros, effect, at) VALUES (?, 'object', '', 'abc', 'accept', NULL, 0.95, '[]', ?, 'm', 10, 'provisional', '')",
                shrincs_api::db::params![object, ["unverified_execution", "I could not execute the tests", "fine"][i as usize % 3]])?;
            db.run("INSERT INTO execution_attestations (object, content_hash, job_type, status, exit_code, duration_s, toolchain_digest, log_excerpt, check_url, at, delivery_key) VALUES (?, ?, 'crosstest', ?, 0, ?, ?, ?, NULL, ?, ?)",
                shrincs_api::db::params![object, ["abc", "other"][i as usize / 3 % 2], ["passed", "failed"][i as usize % 2], i, (i % 4 == 0).then_some("sha256:x"), TEXTS[i as usize % 7], iso(1.0), format!("d{i}")])?;
        }
        // Fulfilled with one answer merged and another open; with the holder as the second author; and one past only its last deadline.
        for (n, state, deadline) in [(1, "fulfilled", iso(-1.0)), (2, "fulfilled", iso(-1.0)), (3, "active", iso(0.1))] {
            let lease = format!("LSE-9{n:05}");
            db.run("INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, ended_at, last_checkpoint_at) VALUES (?, ?, 1, 1001, 'lead-research', '{}', ?, '', ?, ?, ?, ?, '')",
                shrincs_api::db::params![lease, format!("TASK-80000{n}"), iso(1.0), iso(-1.0), deadline, state, (state != "active").then(|| iso(0.1))])?;
        }
        for (pr, author, state, lease, closing) in [(1, 1001, "merged", 1, 1), (2, 1001, "open", 1, 0), (3, 1002, "merged", 2, 1), (4, 1001, "merged", 2, 0)] {
            db.run("INSERT INTO prs (pr, author, state, updated_at) VALUES (?, ?, ?, ?)", shrincs_api::db::params![pr, author, state, iso(3.0)])?;
            db.run("INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at) VALUES (?, ?, '', '', '', ?, '')", shrincs_api::db::params![format!("LSE-9{lease:05}"), pr, closing])?;
        }
        Ok(())
    }).unwrap();
    db.tx(|| { for _ in 0..9000 { post_on(&db, None) } Ok(()) }).unwrap();
}
fn post(s: &Setup, reverses: Option<i64>) {
    post_on(&s.db(), reverses);
}
fn post_on(db: &Db, reverses: Option<i64>) {
    let seq = db.count("SELECT MAX(seq) FROM ledger", []).unwrap() + 1;
    let i = seq as usize;
    let event = if reverses.is_some() { ["points-reversal", "reconcile-adjust"][i % 2] } else { ["task-done", "finding-refuted", "review"][i % 3] };
    let reason = reverses.filter(|_| i.is_multiple_of(3)).map(|_| format!("Outcome changed from refuted to accepted (review round 1; reviews REV-{seq:06})"));
    db.run("INSERT INTO ledger (seq, person, centipoints, event, subject, policy_version, at, agent, reverses, reversal_reason) VALUES (?, ?, ?, ?, ?, 'p1', ?, ?, ?, ?)",
        shrincs_api::db::params![seq, 1000 + seq % 60, seq * 25 - 100, event, TEXTS[i % 7], js::iso(NOW + seq), (!i.is_multiple_of(4)).then_some(AGENTS[i % 6]), reverses, reason]).unwrap();
}

/// Random changes between builds, each build compared with one from nothing.
#[test]
fn every_change_is_seen() {
    let s = Setup::new();
    fill(&s);
    let (mut kept, mut r) = (Kept::default(), Rng(0x5eed));
    let worked = std::cell::RefCell::new(std::collections::BTreeSet::new());
    s.check(&mut kept, "first");
    s.check(&mut kept, "nothing changed");
    for round in 0..60 {
        let mut what = format!("round {round}:");
        for _ in 0..1 + r.below(4) {
            let (n, db) = (r.below(4000), s.db());
            let (lease, task, text) = (format!("LSE-8{n:05}"), format!("TASK-8{n:05}"), r.one(&TEXTS));
            let now = js::iso(s.now());
            let kind = r.below(23);
            let run = |sql: &str, p: &[&dyn shrincs_api::db::ToSql]| if db.try_run(sql, p).is_ok_and(|n| n > 0) { worked.borrow_mut().insert(kind); };
            what += &format!(" {kind}({n})");
            match kind {
                0 => run("UPDATE leases SET last_heartbeat_at = ? WHERE id = ?", &[&now, &lease]),
                1 => run("UPDATE leases SET state = ?, ended_at = ?, release_reason = 'guardrail' WHERE id = ?", &[&r.one(&["active", "released", "fulfilled"]), &now, &lease]),
                2 => run("INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at) VALUES (?, ?, 2, 1001, 'x', '{}', ?, '', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 'active', '')", &[&format!("LSE-7{n:05}"), &task, &now]),
                3 => run("INSERT INTO notes (lease, task, author, type, content, at) VALUES (?, ?, 1001, 'progress', ?, ?)", &[&lease, &task, &text, &now]),
                4 => run("INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES (?, ?, 'GRV', 1001, '')", &[&format!("GRV-{round}-{n}"), &lease]),
                5 => run("UPDATE submissions SET pr_url = ?, at = ? WHERE lease = ?", &[&text, &now, &lease]),
                6 => run("UPDATE prs SET state = ? WHERE lease = ?", &[&r.one(&["open", "merged", "closed"]), &lease]),
                7 => run("UPDATE people SET login = ?, tier = ? WHERE id = ?", &[&format!("new-{round}"), &r.one(&["T0", "T1", "T3"]), &(1000 + n as i64 % 60)]),
                8 => run("INSERT INTO people (id, login, created_at, updated_at) VALUES (?, ?, '', '')", &[&(1060 + n as i64), &text]),
                9 => run("UPDATE tasks SET flagged = 1 - flagged, title = ?, priority = priority + 1 WHERE id = ?", &[&text, &task]),
                10 => run("UPDATE tasks SET base_state = ?, backlog = 1 - backlog WHERE id = ?", &[&r.one(&["open", "done"]), &task]),
                11 => run("DELETE FROM tasks WHERE id = ?", &[&task]),
                12 => run("INSERT OR REPLACE INTO designations (object, kind, job, content_hash, verdict, confidence, citations, reasoning, model, cost_micros, effect, at) VALUES (?, 'finding', '', '', 'x', 0.5, '[]', ?, 'm', 1234, 'decided', ?)", &[&format!("FND-{n}"), &text, &now]),
                13 => run("INSERT INTO implementer_entries (id, kind, subject, author, version, body, round_task, why, at) VALUES (?, 'question', 'general', 1002, 1, ?, ?, ?, ?)", &[&format!("ASK-{round}{n}"), &format!("Title\n\n{text}"), &task, &text, &now]),
                14 => run("INSERT OR REPLACE INTO controls (scope, value, reason, by, at) VALUES (?, ?, 'r', 'u1', ?)", &[&r.one(&["kind:lead-research", "throughput:1003"]), &r#"{"paused":true,"profile":"earned-proven","expires":"2026-12-30T00:00:00.000Z"}"#, &now]),
                15 => db.tx(|| { for _ in 0..r.below(2000) { post_on(&db, None) } Ok(()) }).unwrap(),
                16 => { drop(db); post(&s, Some(1 + n as i64)) }
                // An entry that names a later one: what it says changes when that one comes.
                17 => { let last = db.count("SELECT MAX(seq) FROM ledger", []).unwrap(); drop(db); post(&s, Some(last + 3)); for _ in 0..r.below(3) { post(&s, None) } }
                // Past the grace, the week or a pause.
                18 => drop(s.env.clock.fetch_add([60_000, 3_600_000, 86_400_000][n % 3], Ordering::SeqCst)),
                19 => { let mut c = s.env.app.content.write(); let mut p = (*c.policy).clone(); p.0["leases"]["review_kinds"] = serde_json::json!([format!("k{round}")]); c.policy = Arc::new(Policy(p.0)); }
                20 => {
                    // New content, imported.
                    let mut repo = loader::load_repo(&common::fixture()).unwrap();
                    let gone = repo.tasks.len() - 1 - n % 3;
                    repo.tasks.truncate(gone);
                    repo.findings.truncate(repo.findings.len().saturating_sub(n % 2));
                    s.env.app.ctx(db).replacing(|ctx| import_repo(ctx, "r", "u1", Some(Arc::new(repo)), true)).unwrap();
                }
                22 => run("INSERT INTO execution_attestations (object, content_hash, job_type, status, exit_code, duration_s, log_excerpt, at, delivery_key) VALUES (?, 'abc', 'crosstest', ?, 1, 2, ?, ?, ?) ON CONFLICT(object, content_hash, job_type) DO UPDATE SET status = excluded.status, log_excerpt = excluded.log_excerpt, at = excluded.at, delivery_key = excluded.delivery_key",
                    &[&format!("TVS-{:04}", n % 400), &r.one(&["passed", "failed", "timeout"]), &text, &now, &format!("e{round}-{n}")]),
                _ => run("INSERT INTO orchestrator_runs (id, at, data) VALUES (?, ?, ?)", &[&format!("RUN-{round}-{n}"), &now, &r#"{ "b": 1.0, "a": "é" }"#]),
            }
        }
        s.check(&mut kept, &what);
    }
    // Each kind of change by a statement happened, not only its attempt.
    assert_eq!(worked.into_inner(), (0..15).chain([21, 22]).collect());
}

/// The snapshot shows the runs, what they settled, and a focus symposium whose first lab has an answer in review: its other labs go on.
#[test]
fn runs_and_focus_labs() {
    let s = Setup::new();
    fill(&s);
    let (full, site) = s.build(&s.env.app, &s.beside, &mut Kept::default()).unwrap();
    let v: serde_json::Value = serde_json::from_slice(&full).unwrap();
    let sv: serde_json::Value = serde_json::from_slice(&site).unwrap();
    assert_eq!(sv["execution_attestations"].as_array().unwrap().len(), 300);
    assert!(sv["execution_attestations"][0].get("log_excerpt").is_none());
    assert!(sv.get("follow_ups").is_none());
    assert!(site.len() < full.len());
    assert_eq!(v["execution_attestations"].as_array().unwrap().len(), 300);
    let effects: std::collections::HashSet<&str> = v["designations"].as_array().unwrap().iter().filter(|d| d["object"].as_str().unwrap().starts_with("TVS-")).map(|d| d["effect"].as_str().unwrap()).collect();
    assert!(effects.len() > 1, "{effects:?}");
    let board: Vec<&str> = v["research"]["questions"].as_array().unwrap().iter().map(|q| q["task"].as_str().unwrap()).collect();
    assert_eq!((board.contains(&"TASK-700001"), board.contains(&"TASK-700002")), (true, false), "{board:?}");
}

/// The kept blocks of the ledger are not used when they are not its begin.
#[test]
fn another_ledger() {
    let s = Setup::new();
    fill(&s);
    let mut kept = Kept::default();
    s.check(&mut kept, "first");
    // An entry names one that comes much later: what it says changes then.
    let more = |n: usize| { let db = s.db(); db.tx(|| { for _ in 0..n { post_on(&db, None) } Ok(()) }).unwrap() };
    let last = s.db().count("SELECT MAX(seq) FROM ledger", []).unwrap();
    post(&s, Some(last + 5000));
    more(4000);
    s.check(&mut kept, "the later entry is missing");
    more(4000);
    s.check(&mut kept, "the later entry is there");
    for (what, sql) in [
        ("an entry is gone", "DELETE FROM ledger WHERE seq = 77"), ("one is put in", "INSERT INTO ledger SELECT 77, person, centipoints, 'late', subject, policy_version, at, agent, reverses, reversal_reason FROM ledger WHERE seq = 78"),
        ("a shorter one", "DELETE FROM ledger WHERE seq > 5000"), ("none", "DELETE FROM ledger"),
    ] {
        s.db().batch(&format!("DROP TRIGGER IF EXISTS ledger_no_delete; {sql}")).unwrap();
        s.check(&mut kept, what);
    }
    post(&s, None);
    s.check(&mut kept, "one again");
}

/// All threads see one state, also while somebody writes all the time.
#[test]
fn one_state_for_all_threads() {
    let s = Setup::new();
    fill(&s);
    let (done, mut kept) = (AtomicBool::new(false), Kept::default());
    s.db().run("INSERT INTO intake (id, pr, body, pr_url, title, claim, finding_type, claimed_severity, author, author_login, received_at, state) SELECT 'INT-1', 1, '', '', '0', '', '', '', 1, '', '', 'intake'", []).unwrap();
    std::thread::scope(|t| {
        t.spawn(|| {
            let mut n = 0;
            while !done.load(Ordering::SeqCst) {
                n += 1;
                let (db, text) = (s.db(), format!("n{n}"));
                db.tx(|| {
                    db.run("UPDATE intake SET title = ? WHERE id = 'INT-1'", [&text])?;
                    db.run("UPDATE people SET login = ? WHERE id = 1000", [&text])?;
                    db.run("UPDATE leases SET public_reason = ? WHERE id IN ('LSE-800000', 'LSE-803996')", [&text])?;
                    db.run("UPDATE tasks SET title = ? WHERE id = 'TASK-800001'", [&text]).map(drop)
                }).unwrap();
                drop(db);
                std::thread::sleep(std::time::Duration::from_micros(300));
            }
        });
        let mut seen = std::collections::HashSet::new();
        // A busy disk can hold up the writer: until enough states were seen, however long that takes.
        for round in 0.. {
            if round >= 60 && seen.len() > 30 { break }
            if round == 2000 { done.store(true, Ordering::SeqCst); panic!("only {} states", seen.len()) }
            let (text, _site) = s.build(&s.env.app, &s.beside, &mut kept).unwrap();
            let v: serde_json::Value = serde_json::from_slice(&text).unwrap();
            let find = |section: &str, key: &str, id: serde_json::Value, field: &str| v[section].as_array().unwrap().iter().find(|x| x[key] == id).unwrap_or_else(|| panic!("{id}"))[field].as_str().unwrap_or("").to_owned();
            let all = [
                find("intake", "id", "INT-1".into(), "title"), find("people", "id", 1000.into(), "login"), find("leases", "id", "LSE-800000".into(), "public_reason"),
                find("leases", "id", "LSE-803996".into(), "public_reason"), find("tasks", "id", "TASK-800001".into(), "title"),
            ];
            if round > 0 || all[1].starts_with('n') {
                if all.iter().any(|x| *x != all[0]) { done.store(true, Ordering::SeqCst); panic!("round {round}: {all:?}") }
            }
            seen.insert(all[0].clone());
        }
        done.store(true, Ordering::SeqCst);
    });
}
