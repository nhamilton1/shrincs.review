//! Which tasks are answered or have an answer in review, kept between requests for the writer. Reading it anew joins every
//! submission and pull request ever made with its lease, which next-task, claim and the sweep each did while they held the writer.
//!
//! SQLite reports every row that the writer's connection changes. Only the tasks behind changed submissions, pull requests and new
//! leases are looked at again. `answered_or_pending_task_ids` gives the same from the tables alone: debug builds compare the two.
use crate::{checker::model::RepoContent, context::{App, Ctx}, db::{Db, Shared}, tasks::{AnsweredOrPending, answer_index, read_answered_or_pending, repo_answers}, util::Res};
use indexmap::IndexSet;
use parking_lot::Mutex;
use rusqlite::hooks::Action;
use std::{collections::{HashMap, HashSet, VecDeque}, sync::{Arc, Weak, atomic::{AtomicBool, AtomicU64, Ordering}}};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Row {
    Pr(i64),
    /// By rowid: a deleted one has nothing else left.
    Submission(i64),
    Lease(i64),
}

#[derive(Clone, PartialEq, Eq)]
struct LeaseLinkState {
    id: String,
    task: String,
    holder: i64,
    orphan_open: bool,
}

struct Kept {
    repo: Option<Weak<RepoContent>>,
    /// `PRAGMA data_version`: another process has written when it changes.
    version: i64,
    /// `meta` `EXTERNAL_EPOCH` when the sets were read from the tables: another process that may change leases, pull requests or
    /// submissions moves it (`note_external_write`). A move of `version` alone (the WAL backup's checkpoints) changes none of them.
    external_epoch: Option<String>,
    sets: AnsweredOrPending,
    /// Tasks answered by SQLite rows (`prs`/`submissions`), independent of `ctx.repo` swaps.
    db_answered: IndexSet<String>,
    /// Tasks answered by `ctx.repo` (`answer_index`), recomputed in memory on content-sync swaps.
    repo_answered: IndexSet<String>,
    /// Pull request -> the task of the lease it names.
    pr_task: HashMap<i64, String>,
    /// Rowid of a submission -> its task.
    submission_task: HashMap<i64, String>,
    /// Rowid of a lease -> link-relevant fields; skips heartbeat/extend/grace noise that cannot change `sets`.
    lease_state: HashMap<i64, LeaseLinkState>,
    /// Lease ID -> `(task, holder)` for zero-SQL `repo_answered` updates on `content-sync` repo swaps.
    lease_by_id: HashMap<String, (String, i64)>,
}

struct Published {
    seq: u64,
    repo: Option<Weak<RepoContent>>,
    sets: AnsweredOrPending,
}

const MAX_PUBLISHED: usize = 4;

#[derive(Default)]
pub struct Links {
    watched: AtomicBool,
    /// Each with the transaction that changed it last.
    changed: Arc<Mutex<HashMap<Row, u64>>>,
    /// Counts the transactions that ended.
    ended: Arc<AtomicU64>,
    kept: Mutex<Option<Kept>>,
    /// Monotonic generation bumped when `published` advances.
    sets_gen: AtomicU64,
    /// Recent clean committed snapshots shared with readers whose `begin_snapshot()` observed the same `gen`.
    published: Mutex<VecDeque<Published>>,
}

/// The `meta` key that another process moves after it may have written leases, pull requests or submissions.
pub const EXTERNAL_EPOCH: &str = "links.external_epoch";

/// For a process other than the server (an operator command), after it may have written: the server's kept sets are read again
/// from the tables instead of being updated from what the server itself changed.
pub fn note_external_write(db: &Db) -> Res {
    let next = db.get_meta(EXTERNAL_EPOCH)?.and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) + 1;
    db.set_meta(EXTERNAL_EPOCH, &next.to_string())
}

/// From here on `writer` reports what it changes, to `also` too: a connection has one hook. Without this nothing is kept.
pub fn watch(app: &App, writer: &Shared, also: impl Fn(&str) + Send + 'static) {
    let links = app.state.get(Links::default);
    let (changed, ended) = (links.changed.clone(), links.ended.clone());
    let end = { let ended = ended.clone(); move || { ended.fetch_add(1, Ordering::Relaxed); } };
    let mut writer = writer.lock();
    let hooked = writer.commit_hook(Some({ let end = end.clone(); move || { end(); false } })).and_then(|_| writer.rollback_hook(Some(end)));
    let hooked = hooked.and_then(|_| writer.update_hook(Some(move |_action: Action, _: &str, table: &str, rowid: i64| {
        also(table);
        let row = match table {
            "prs" => Row::Pr(rowid),
            "submissions" => Row::Submission(rowid),
            // Lease state changes can alter whether an orphan (`prs` absent) submission holds a task in review (#75056).
            "leases" => Row::Lease(rowid),
            _ => return,
        };
        changed.lock().insert(row, ended.load(Ordering::Relaxed));
    })));
    links.watched.store(hooked.is_ok(), Ordering::Release);
}

/// After a change that the rows do not tell.
pub fn forget(app: &App) {
    let links = app.state.get(Links::default);
    let _old = links.kept.lock().take();
    links.published.lock().clear();
    links.sets_gen.fetch_add(1, Ordering::AcqRel);
}

/// Current clean published generation for a reader starting `begin_snapshot()`, or `None` when
/// writer-hook changes are pending or no snapshot has been published yet.
pub fn snapshot_gen(app: &App) -> Option<u64> {
    let links = app.state.peek::<Links>()?;
    if !links.watched.load(Ordering::Acquire) || !links.changed.lock().is_empty() {
        return None;
    }
    links.published.lock().back().map(|p| p.seq)
}

fn same_repo(a: &Option<Weak<RepoContent>>, b: &Option<Arc<RepoContent>>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => a.upgrade().is_some_and(|a| Arc::ptr_eq(&a, b)),
        (None, None) => true,
        _ => false,
    }
}

fn compute_repo_answered(ctx: &Ctx, lease_by_id: &HashMap<String, (String, i64)>) -> IndexSet<String> {
    let mut out = IndexSet::new();
    let Some(idx) = answer_index(ctx) else { return out };
    out.extend(idx.by_task.keys().cloned());
    if !idx.by_lease.is_empty() {
        let mut by_lease: Vec<(&str, &str)> = idx
            .by_lease
            .iter()
            .filter_map(|(lease, records)| {
                let (task, holder) = lease_by_id.get(lease)?;
                records.iter().any(|r| idx.lease_record_answers(r, task, *holder)).then_some((lease.as_str(), task.as_str()))
            })
            .collect();
        by_lease.sort_unstable_by_key(|(lease, _)| *lease);
        for (_, task) in by_lease {
            out.insert(task.to_owned());
        }
    }
    out
}

fn read_db_answered_and_pending(ctx: &Ctx) -> Res<(IndexSet<String>, IndexSet<String>)> {
    let (mut answered, mut pending) = (IndexSet::new(), IndexSet::new());
    let submitted = ctx.db.all::<(String, String)>(
        "SELECT l.task, COALESCE(p.state, 'open') AS pstate
         FROM submissions s NOT INDEXED
         JOIN leases l ON l.id = s.lease
         LEFT JOIN prs p ON p.pr = s.pr
         WHERE (s.closing = 1 OR s.finding_id IS NOT NULL)
           AND (p.state IN ('open', 'merged')
                OR (p.pr IS NULL AND (l.state IN ('active', 'fulfilled') OR (l.state = 'released' AND COALESCE(l.release_reason, 'submitted') = 'submitted'))))", [],
    )?;
    let linked = ctx.db.all::<(String, String)>("SELECT DISTINCT l.task, p.state FROM prs p JOIN leases l ON l.id = p.lease WHERE p.state IN ('open', 'merged')", [])?;
    for (task, state) in submitted.into_iter().chain(linked) {
        if state == "merged" { answered.insert(task); } else { pending.insert(task); }
    }
    Ok((answered, pending))
}

/// Drain pending writer-hook changes into `Kept` and refresh the reader-visible `published` snapshot.
/// Called at the end of writer requests/jobs while still holding the writer mutex so readers get O(1) hits.
pub fn sync_after_write(ctx: &Ctx) {
    if ctx.db.is_reader() || ctx.db.in_transaction() || ctx.db.suppressed.get() || ctx.is_staged() {
        return;
    }
    let links = ctx.app.state.get(Links::default);
    if !links.watched.load(Ordering::Acquire) {
        return;
    }
    let needs_sync = !links.changed.lock().is_empty()
        || links.published.lock().back().is_none_or(|p| !same_repo(&p.repo, &ctx.repo));
    if !needs_sync {
        return;
    }
    // Only a cheap, incremental sync here, after every write. When another process may have changed the rows (`still_valid`),
    // `kept` would rebuild the sets from every lease, pull request and submission: about a second with the writer held, and
    // production heartbeats paid it (2026-12-23). Forget them instead: the next caller that needs them builds them, and readers
    // read the tables meanwhile.
    let Ok(version) = ctx.db.count("PRAGMA data_version", []) else { return };
    let valid = links.kept.lock().as_ref().map(|k| still_valid(ctx, k, version));
    match valid {
        Some(Ok(true)) => drop(kept(ctx)),
        Some(_) => forget(&ctx.app),
        None => {}
    }
}

/// Whether `k` can be updated from the server's own changes: nobody else has written since it was read (`version`), or only a
/// process that changes none of its rows (the WAL backup's checkpoints move `data_version` several times a minute, and each
/// move rebuilt the sets on the next `next` or `claim`).
fn still_valid(ctx: &Ctx, k: &Kept, version: i64) -> Res<bool> {
    Ok(k.version == version || k.external_epoch == ctx.db.get_meta(EXTERNAL_EPOCH)?)
}

/// The sets for the caller's view of the database. None when they have to be read.
pub fn kept(ctx: &Ctx) -> Res<Option<AnsweredOrPending>> {
    // An import works on content that may never come into force, and a rebuild on its own order of events.
    if ctx.db.suppressed.get() || ctx.is_staged() {
        return Ok(None);
    }
    let links = ctx.app.state.get(Links::default);
    if !links.watched.load(Ordering::Acquire) {
        return Ok(None);
    }
    if ctx.db.is_reader() {
        let Some(seq) = ctx.reader_links_gen else { return Ok(None) };
        let pub_guard = links.published.lock();
        if let Some(p) = pub_guard.iter().rev().find(|p| p.seq == seq && same_repo(&p.repo, &ctx.repo)) {
            return Ok(Some(p.sets.clone()));
        }
        return Ok(None);
    }
    let mut slot = links.kept.lock();
    let version = ctx.db.count("PRAGMA data_version", [])?;
    let changed: Vec<Row> = links.changed.lock().keys().copied().collect();
    // Taken out while it changes: after an error it is gone.
    // On a `content-sync` repo swap (`k.version == version` but `k.repo != ctx.repo`), keep all 500k+ SQLite
    // row maps intact and recompute only `repo_answered` in memory instead of rescanning the full database.
    let valid = match slot.take() {
        Some(k) => still_valid(ctx, &k, version)?.then_some(k),
        None => None,
    };
    let next = match valid {
        Some(mut k) => {
            k.version = version;
            k.update(ctx, &changed)?;
            if !same_repo(&k.repo, &ctx.repo) {
                k.refresh_repo(ctx);
            }
            k
        }
        None => {
            // Before the tables: a process that writes after this moves it again.
            let external_epoch = ctx.db.get_meta(EXTERNAL_EPOCH)?;
            let _job = ctx.app.heavy_job("links-rebuild");
            let (db_answered, db_pending) = read_db_answered_and_pending(ctx)?;
            let pr_task: HashMap<i64, String> = ctx.db.all::<(i64, String)>("SELECT p.pr, l.task FROM prs p JOIN leases l ON l.id = p.lease", [])?.into_iter().collect();
            let submission_task: HashMap<i64, String> = ctx.db.all::<(i64, String)>("SELECT s.rowid, l.task FROM submissions s JOIN leases l ON l.id = s.lease", [])?.into_iter().collect();
            let mut lease_state = HashMap::new();
            let mut lease_by_id = HashMap::new();
            for (rowid, id, task, holder, orphan_open) in ctx.db.all::<(i64, String, String, i64, bool)>(
                "SELECT rowid, id, task, holder,
                   (state IN ('active', 'fulfilled') OR (state = 'released' AND COALESCE(release_reason, 'submitted') = 'submitted'))
                 FROM leases",
                [],
            )? {
                lease_by_id.insert(id.clone(), (task.clone(), holder));
                lease_state.insert(rowid, LeaseLinkState { id, task, holder, orphan_open });
            }
            let repo_answered = compute_repo_answered(ctx, &lease_by_id);
            let mut all_answered = repo_answered.clone();
            all_answered.extend(db_answered.iter().cloned());
            let sets = AnsweredOrPending { answered: all_answered.into(), pending: db_pending.into() };
            Kept {
                repo: ctx.repo.as_ref().map(Arc::downgrade), version, external_epoch, sets, db_answered, repo_answered, pr_task, submission_task, lease_state, lease_by_id,
            }
        }
    };
    // A rollback, also one of a savepoint, reports nothing: a row stays here until it was looked at after the end of the transaction
    // that changed it.
    let ended = links.ended.load(Ordering::Relaxed);
    let clean = {
        let mut ch = links.changed.lock();
        ch.retain(|_, at| *at >= ended);
        ch.is_empty()
    };
    let sets = next.sets.clone();
    if cfg!(debug_assertions) {
        let read = read_answered_or_pending(ctx)?;
        assert!(*sets.answered == *read.answered && *sets.pending == *read.pending, "the kept answers differ from the tables");
    }
    if clean && !ctx.db.in_transaction() {
        let mut pub_guard = links.published.lock();
        let unchanged = pub_guard.back().is_some_and(|p| {
            same_repo(&p.repo, &ctx.repo)
                && Arc::ptr_eq(&p.sets.answered, &sets.answered)
                && Arc::ptr_eq(&p.sets.pending, &sets.pending)
        });
        if !unchanged {
            let seq = links.sets_gen.fetch_add(1, Ordering::AcqRel) + 1;
            if pub_guard.len() >= MAX_PUBLISHED {
                pub_guard.pop_front();
            }
            pub_guard.push_back(Published { seq, repo: ctx.repo.as_ref().map(Arc::downgrade), sets: sets.clone() });
        }
    }
    *slot = Some(next);
    Ok(Some(sets))
}

impl Kept {
    fn refresh_repo(&mut self, ctx: &Ctx) {
        let next_repo = compute_repo_answered(ctx, &self.lease_by_id);
        if next_repo != self.repo_answered {
            let mut all = next_repo.clone();
            all.extend(self.db_answered.iter().cloned());
            self.sets.answered = all.into();
            self.repo_answered = next_repo;
        }
        self.repo = ctx.repo.as_ref().map(Arc::downgrade);
    }

    fn update(&mut self, ctx: &Ctx, changed: &[Row]) -> Res {
        let mut tasks: HashSet<String> = HashSet::new();
        let (mut prs, mut submissions) = (vec![], vec![]);
        for row in changed {
            match *row {
                Row::Pr(pr) => {
                    prs.push(pr);
                    tasks.extend(ctx.db.all::<String>("SELECT l.task FROM submissions s JOIN leases l ON l.id = s.lease WHERE s.pr = ?", [pr])?);
                }
                Row::Submission(id) => submissions.push(id),
                Row::Lease(rowid) => {
                    let row = ctx.db.get::<(String, String, i64, bool)>(
                        "SELECT id, task, holder,
                           (state IN ('active', 'fulfilled') OR (state = 'released' AND COALESCE(release_reason, 'submitted') = 'submitted'))
                         FROM leases WHERE rowid = ?",
                        [rowid],
                    )?;
                    let Some((lease, task, holder, orphan_open)) = row else {
                        if let Some(prev) = self.lease_state.remove(&rowid) {
                            self.lease_by_id.remove(&prev.id);
                            tasks.insert(prev.task);
                            prs.extend(ctx.db.all::<i64>("SELECT pr FROM prs WHERE lease = ?", [&prev.id])?);
                            submissions.extend(ctx.db.all::<i64>("SELECT rowid FROM submissions WHERE lease = ?", [&prev.id])?);
                        }
                        continue;
                    };
                    let next = LeaseLinkState { id: lease.clone(), task: task.clone(), holder, orphan_open };
                    if self.lease_state.get(&rowid) == Some(&next) {
                        continue;
                    }
                    if let Some(prev) = self.lease_state.insert(rowid, next) {
                        if prev.id != lease {
                            self.lease_by_id.remove(&prev.id);
                            prs.extend(ctx.db.all::<i64>("SELECT pr FROM prs WHERE lease = ?", [&prev.id])?);
                            submissions.extend(ctx.db.all::<i64>("SELECT rowid FROM submissions WHERE lease = ?", [&prev.id])?);
                        }
                        if prev.task != task {
                            tasks.insert(prev.task);
                        }
                    }
                    self.lease_by_id.insert(lease.clone(), (task.clone(), holder));
                    tasks.insert(task);
                    prs.extend(ctx.db.all::<i64>("SELECT pr FROM prs WHERE lease = ?", [&lease])?);
                    submissions.extend(ctx.db.all::<i64>("SELECT rowid FROM submissions WHERE lease = ?", [&lease])?);
                }
            }
        }
        for (ids, known, sql) in [
            (prs, &mut self.pr_task, "SELECT l.task FROM prs p JOIN leases l ON l.id = p.lease WHERE p.pr = ?"),
            (submissions, &mut self.submission_task, "SELECT l.task FROM submissions s JOIN leases l ON l.id = s.lease WHERE s.rowid = ?"),
        ] {
            for id in ids {
                let now = ctx.db.get::<String>(sql, [id])?;
                tasks.extend(now.iter().cloned());
                tasks.extend(match now { Some(t) => known.insert(id, t), None => known.remove(&id) });
            }
        }
        for task in tasks {
            let states = ctx.db.all::<String>(
                "SELECT CASE
                   WHEN p.state = 'merged' THEN 'merged'
                   WHEN p.state = 'open' OR (p.pr IS NULL AND (l.state IN ('active', 'fulfilled') OR (l.state = 'released' AND COALESCE(l.release_reason, 'submitted') = 'submitted'))) THEN 'open'
                   ELSE 'closed'
                 END
                 FROM leases l JOIN submissions s ON s.lease = l.id LEFT JOIN prs p ON p.pr = s.pr WHERE l.task = ?1 AND (s.closing = 1 OR s.finding_id IS NOT NULL)
                 UNION SELECT p.state FROM leases l JOIN prs p ON p.lease = l.id WHERE l.task = ?1", [&task],
            )?;
            let has = |state: &str| states.iter().any(|s| s == state);
            let db_ans = has("merged");
            if db_ans { self.db_answered.insert(task.clone()); } else { self.db_answered.shift_remove(&task); }
            let repo_ans = repo_answers(ctx, &task)?;
            if repo_ans { self.repo_answered.insert(task.clone()); } else { self.repo_answered.shift_remove(&task); }
            for (set, now) in [(&mut self.sets.answered, db_ans || repo_ans), (&mut self.sets.pending, has("open"))] {
                if now != set.contains(&task) {
                    let set = Arc::make_mut(set);
                    if now { set.insert(task.clone()); } else { set.shift_remove(&task); }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        checker::loader,
        context::{ApiConfig, ApiSecrets, CallError, Content, DiskLoader, Flags, Host, Outbound},
        db::{Db, open_db},
    };
    use serde_json::Value;

    struct Dummy;
    impl Host for Dummy {
        fn now(&self) -> i64 { 1_797_300_000_000 }
        fn random(&self) -> f64 { 0.0 }
        fn random_bytes(&self, n: usize) -> Vec<u8> { vec![0; n] }
    }
    impl Outbound for Dummy {
        fn call(&self, _: &str, _: &str, _: &[Value]) -> Result<Value, CallError> { unreachable!() }
    }

    /// Another connection's write that changes none of the rows (the WAL backup's checkpoints) keeps the sets, updated from the
    /// server's own changes. An operator command's write (`note_external_write`) has them forgotten by the hook after a write,
    /// not rebuilt with the writer held, and the next caller reads them again from the tables, with what the command changed.
    #[test]
    fn outside_writes_keep_the_sets_unless_an_operator_command_wrote() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let content = Content { policy: loader::load_policy(root).unwrap().into(), governance: loader::load_governance(root).unwrap().into(), repo: None, repo_root: "".into() };
        let app = Arc::new(App::new(Box::new(Dummy), Box::new(Dummy), Box::new(DiskLoader), ApiConfig::default(), ApiSecrets::default(), Flags::default(), content));
        let dir = std::env::temp_dir().join(format!("shrincs-links-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("api.sqlite");
        let db = open_db(Some(&file)).unwrap();
        watch(&app, &db, |_| {});
        let ctx = app.ctx(Db::hold(&db));
        ctx.db.run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-1', 'TASK-1', 1, 100, 'lead-research', '{}', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-10T01:00:00Z', '2026-12-10T02:00:00Z', 'active', '2026-12-10T00:00:00Z')",
            [],
        ).unwrap();
        ctx.db.run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at)
             VALUES ('LSE-1', 101, 'https://github.com/shrincsnet/shrincs.review/pull/101', 'h', '2026-12-10T00:05:00Z', 1, '2026-12-10T00:05:00Z')",
            [],
        ).unwrap();
        let first = kept(&ctx).unwrap().unwrap();
        assert!(first.pending.contains("TASK-1"));
        let links = app.state.get(Links::default);
        let heartbeat = |at: &str| ctx.db.run("UPDATE leases SET last_heartbeat_at = ? WHERE id = 'LSE-1'", [at]).unwrap();
        let other = open_db(Some(&file)).unwrap();

        // Another connection writes a row the sets do not depend on, then a heartbeat: still kept, no rebuild (same Arcs).
        Db::hold(&other).set_meta("_litestream_like", "1").unwrap();
        heartbeat("2026-12-10T00:10:00Z");
        sync_after_write(&ctx);
        assert!(links.kept.lock().is_some() && links.changed.lock().is_empty());
        let again = kept(&ctx).unwrap().unwrap();
        assert!(Arc::ptr_eq(&again.pending, &first.pending) && Arc::ptr_eq(&again.answered, &first.answered));

        // An operator command merges the pull request and says so: the hook forgets, the next caller reads the tables.
        let op = Db::hold(&other);
        op.run("INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (101, 100, 'merged', 'LSE-1', '2026-12-10T00:15:00Z')", []).unwrap();
        note_external_write(&op).unwrap();
        drop(op);
        heartbeat("2026-12-10T00:20:00Z");
        sync_after_write(&ctx);
        assert!(links.kept.lock().is_none() && links.published.lock().is_empty());
        let read = kept(&ctx).unwrap().unwrap();
        assert!(read.answered.contains("TASK-1") && !read.pending.contains("TASK-1"), "the command's merge is seen");
        drop(ctx);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn heartbeat_update_keeps_arc_ptr_eq_and_state_transitions_and_rollbacks_stay_exact() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let content = Content {
            policy: loader::load_policy(root).unwrap().into(),
            governance: loader::load_governance(root).unwrap().into(),
            repo: None,
            repo_root: "".into(),
        };
        let app = Arc::new(App::new(
            Box::new(Dummy),
            Box::new(Dummy),
            Box::new(DiskLoader),
            ApiConfig::default(),
            ApiSecrets::default(),
            Flags::default(),
            content,
        ));
        let db = open_db(None).unwrap();
        watch(&app, &db, |_| {});
        let ctx = app.ctx(Db::hold(&db));

        ctx.db.run(
            "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
             VALUES ('LSE-1', 'TASK-1', 1, 100, 'lead-research', '{}', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-10T01:00:00Z', '2026-12-10T02:00:00Z', 'active', '2026-12-10T00:00:00Z')",
            [],
        ).unwrap();
        ctx.db.run(
            "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at)
             VALUES ('LSE-1', 101, 'https://github.com/shrincsnet/shrincs.review/pull/101', 'h', '2026-12-10T00:05:00Z', 1, '2026-12-10T00:05:00Z')",
            [],
        ).unwrap();

        let s1 = kept(&ctx).unwrap().unwrap();
        assert!(s1.pending.contains("TASK-1"));

        // Heartbeat-only update must not mutate or clone `answered` or `pending` Arcs.
        ctx.db.run(
            "UPDATE leases SET last_heartbeat_at = '2026-12-10T00:10:00Z', expires_at = '2026-12-10T01:10:00Z', hb_seq = 1 WHERE id = 'LSE-1'",
            [],
        ).unwrap();
        let s2 = kept(&ctx).unwrap().unwrap();
        assert!(Arc::ptr_eq(&s1.answered, &s2.answered));
        assert!(Arc::ptr_eq(&s1.pending, &s2.pending));

        // Transition active -> fulfilled keeps orphan submission pending.
        ctx.db.run("UPDATE leases SET state = 'fulfilled' WHERE id = 'LSE-1'", []).unwrap();
        let s3 = kept(&ctx).unwrap().unwrap();
        assert!(s3.pending.contains("TASK-1"));

        // Transition fulfilled -> released with reason 'submitted' keeps orphan submission pending.
        ctx.db.run("UPDATE leases SET state = 'released', release_reason = 'submitted' WHERE id = 'LSE-1'", []).unwrap();
        let s4 = kept(&ctx).unwrap().unwrap();
        assert!(s4.pending.contains("TASK-1"));

        // Transition released ('submitted') -> released ('other') clears pending.
        ctx.db.run("UPDATE leases SET state = 'released', release_reason = 'other' WHERE id = 'LSE-1'", []).unwrap();
        let s5 = kept(&ctx).unwrap().unwrap();
        assert!(!s5.pending.contains("TASK-1"));

        // Transition back to active, then expired -> clears pending.
        ctx.db.run("UPDATE leases SET state = 'active', release_reason = NULL WHERE id = 'LSE-1'", []).unwrap();
        assert!(kept(&ctx).unwrap().unwrap().pending.contains("TASK-1"));
        ctx.db.run("UPDATE leases SET state = 'expired' WHERE id = 'LSE-1'", []).unwrap();
        assert!(!kept(&ctx).unwrap().unwrap().pending.contains("TASK-1"));

        // Tx rollback restores state accurately (debug_assertions compares against full table read).
        ctx.db.run("UPDATE leases SET state = 'active' WHERE id = 'LSE-1'", []).unwrap();
        assert!(kept(&ctx).unwrap().unwrap().pending.contains("TASK-1"));
        let _: crate::util::Res<()> = ctx.db.tx(|| {
            ctx.db.run("UPDATE leases SET state = 'released', release_reason = 'other' WHERE id = 'LSE-1'", [])?;
            assert!(!kept(&ctx)?.unwrap().pending.contains("TASK-1"));
            Err(crate::util::Error::Internal("force rollback".into()))
        });
        assert!(kept(&ctx).unwrap().unwrap().pending.contains("TASK-1"));

        // Nested savepoint rollback inside an outer transaction also restores state accurately.
        ctx.db.tx(|| {
            let _: crate::util::Res<()> = ctx.db.tx(|| {
                ctx.db.run("UPDATE leases SET state = 'expired' WHERE id = 'LSE-1'", [])?;
                assert!(!kept(&ctx)?.unwrap().pending.contains("TASK-1"));
                Err(crate::util::Error::Internal("force savepoint rollback".into()))
            });
            assert!(kept(&ctx)?.unwrap().pending.contains("TASK-1"));
            Ok(())
        }).unwrap();
        assert!(kept(&ctx).unwrap().unwrap().pending.contains("TASK-1"));

        // Delete lease clears pending.
        ctx.db.run("DELETE FROM leases WHERE id = 'LSE-1'", []).unwrap();
        assert!(!kept(&ctx).unwrap().unwrap().pending.contains("TASK-1"));
    }

    #[test]
    fn published_snapshot_shares_arc_with_readers_and_invalidates_on_unflushed_writes() {
        let dir = std::env::temp_dir().join(format!("shrincs-links-reader-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.sqlite");
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let content = Content {
            policy: loader::load_policy(root).unwrap().into(),
            governance: loader::load_governance(root).unwrap().into(),
            repo: None,
            repo_root: "".into(),
        };
        let app = Arc::new(App::new(
            Box::new(Dummy),
            Box::new(Dummy),
            Box::new(DiskLoader),
            ApiConfig::default(),
            ApiSecrets::default(),
            Flags::default(),
            content,
        ));
        let writer = open_db(Some(&db_path)).unwrap();
        let reader = crate::db::open_reader(&db_path).unwrap();
        watch(&app, &writer, |_| {});

        {
            let wctx = app.ctx(Db::hold(&writer));
            wctx.db.run(
                "INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, state, last_checkpoint_at)
                 VALUES ('LSE-R1', 'TASK-R1', 1, 100, 'lead-research', '{}', '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z', '2026-12-10T01:00:00Z', '2026-12-10T02:00:00Z', 'active', '2026-12-10T00:00:00Z')",
                [],
            ).unwrap();
            wctx.db.run(
                "INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, at)
                 VALUES ('LSE-R1', 201, 'https://github.com/shrincsnet/shrincs.review/pull/201', 'h', '2026-12-10T00:05:00Z', 1, '2026-12-10T00:05:00Z')",
                [],
            ).unwrap();
            let w1 = kept(&wctx).unwrap().unwrap();
            assert!(w1.pending.contains("TASK-R1"));
            sync_after_write(&wctx);
            drop(wctx);

            // Reader starting after sync gets the exact same Arc with zero full-table scan.
            let rctx = app.ctx(Db::hold_reader(&reader));
            assert!(rctx.reader_links_gen.is_some());
            let r1 = kept(&rctx).unwrap().expect("reader hits published snapshot");
            assert!(Arc::ptr_eq(&w1.answered, &r1.answered));
            assert!(Arc::ptr_eq(&w1.pending, &r1.pending));
            drop(rctx);

            // An unflushed write marks changed non-empty so readers cleanly fall back until synced.
            let wctx2 = app.ctx(Db::hold(&writer));
            wctx2.db.run(
                "INSERT INTO prs (pr, author, state, lease, updated_at) VALUES (201, 100, 'merged', 'LSE-R1', '2026-12-10T00:06:00Z')",
                [],
            ).unwrap();
            let rctx2 = app.ctx(Db::hold_reader(&reader));
            assert!(rctx2.reader_links_gen.is_none());
            assert!(kept(&rctx2).unwrap().is_none());
            drop(rctx2);

            sync_after_write(&wctx2);
            drop(wctx2);

            let rctx3 = app.ctx(Db::hold_reader(&reader));
            let r3 = kept(&rctx3).unwrap().expect("reader hits refreshed snapshot");
            assert!(r3.answered.contains("TASK-R1"));
            assert!(!r3.pending.contains("TASK-R1"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
