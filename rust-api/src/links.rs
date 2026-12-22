//! Which tasks are answered or have an answer in review, kept between requests for the writer. Reading it anew joins every
//! submission and pull request ever made with its lease, which next-task, claim and the sweep each did while they held the writer.
//!
//! SQLite reports every row that the writer's connection changes. Only the tasks behind changed submissions, pull requests and new
//! leases are looked at again. `answered_or_pending_task_ids` gives the same from the tables alone: debug builds compare the two.
use crate::{checker::model::RepoContent, context::{App, Ctx}, db::Shared, tasks::{AnsweredOrPending, read_answered_or_pending, repo_answers}, util::Res};
use parking_lot::Mutex;
use rusqlite::hooks::Action;
use std::{collections::{HashMap, HashSet}, sync::{Arc, Weak, atomic::{AtomicBool, AtomicU64, Ordering}}};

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
    sets: AnsweredOrPending,
    /// Pull request -> the task of the lease it names.
    pr_task: HashMap<i64, String>,
    /// Rowid of a submission -> its task.
    submission_task: HashMap<i64, String>,
    /// Rowid of a lease -> link-relevant fields; skips heartbeat/extend/grace noise that cannot change `sets`.
    lease_state: HashMap<i64, LeaseLinkState>,
}

#[derive(Default)]
pub struct Links {
    watched: AtomicBool,
    /// Each with the transaction that changed it last.
    changed: Arc<Mutex<HashMap<Row, u64>>>,
    /// Counts the transactions that ended.
    ended: Arc<AtomicU64>,
    kept: Mutex<Option<Kept>>,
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
    let _old = app.state.get(Links::default).kept.lock().take();
}

/// The sets for the caller's view of the database. None when they have to be read.
pub fn kept(ctx: &Ctx) -> Res<Option<AnsweredOrPending>> {
    // An import works on content that may never come into force, and a rebuild on its own order of events.
    if ctx.db.is_reader() || ctx.db.suppressed.get() || ctx.is_staged() {
        return Ok(None);
    }
    let links = ctx.app.state.get(Links::default);
    if !links.watched.load(Ordering::Acquire) {
        return Ok(None);
    }
    let mut slot = links.kept.lock();
    let version = ctx.db.count("PRAGMA data_version", [])?;
    let same = |k: &Kept| {
        k.version == version && match (&k.repo, &ctx.repo) {
            (Some(a), Some(b)) => a.upgrade().is_some_and(|a| Arc::ptr_eq(&a, b)),
            (None, None) => true,
            _ => false,
        }
    };
    let changed: Vec<Row> = links.changed.lock().keys().copied().collect();
    // Taken out while it changes: after an error it is gone.
    let next = match slot.take().filter(same) {
        Some(mut k) => { k.update(ctx, &changed)?; k }
        None => Kept {
            repo: ctx.repo.as_ref().map(Arc::downgrade), version, sets: read_answered_or_pending(ctx)?,
            pr_task: ctx.db.all::<(i64, String)>("SELECT p.pr, l.task FROM prs p JOIN leases l ON l.id = p.lease", [])?.into_iter().collect(),
            submission_task: ctx.db.all::<(i64, String)>("SELECT s.rowid, l.task FROM submissions s JOIN leases l ON l.id = s.lease", [])?.into_iter().collect(),
            lease_state: ctx.db.all::<(i64, String, String, i64, bool)>(
                "SELECT rowid, id, task, holder,
                   (state IN ('active', 'fulfilled') OR (state = 'released' AND COALESCE(release_reason, 'submitted') = 'submitted'))
                 FROM leases",
                [],
            )?.into_iter().map(|(rowid, id, task, holder, orphan_open)| (rowid, LeaseLinkState { id, task, holder, orphan_open })).collect(),
        },
    };
    // A rollback, also one of a savepoint, reports nothing: a row stays here until it was looked at after the end of the transaction
    // that changed it.
    let ended = links.ended.load(Ordering::Relaxed);
    links.changed.lock().retain(|_, at| *at >= ended);
    let sets = next.sets.clone();
    if cfg!(debug_assertions) {
        let read = read_answered_or_pending(ctx)?;
        assert!(*sets.answered == *read.answered && *sets.pending == *read.pending, "the kept answers differ from the tables");
    }
    *slot = Some(next);
    Ok(Some(sets))
}

impl Kept {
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
                        if prev.task != task {
                            tasks.insert(prev.task);
                        }
                        if prev.id != lease {
                            prs.extend(ctx.db.all::<i64>("SELECT pr FROM prs WHERE lease = ?", [&prev.id])?);
                            submissions.extend(ctx.db.all::<i64>("SELECT rowid FROM submissions WHERE lease = ?", [&prev.id])?);
                        }
                    }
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
            for (set, now) in [(&mut self.sets.answered, has("merged") || repo_answers(ctx, &task)?), (&mut self.sets.pending, has("open"))] {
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
}
