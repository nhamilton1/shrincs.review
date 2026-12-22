//! Lease commands.
//! Sweeps, ownership checks and writes happen while the request holds the writer. Only `submit` lets go of it, during its call.
use crate::{
    app::{Route, mutation, person_limit}, auth::Auth, context::{CallError, Ctx}, http_boundary::TaskRequest,
    lease_note_validation::validate_note_text, leases::{self, LeaseRow, lease_row, settle_lease, sweep_if_stale}, mutation_boundary::Access::Contributor, replenish, throughput::is_schnitzel, util::{Error, Object, Res, not_found},
};
use rusqlite::params;
use serde_json::{Value, json};

pub const ROUTES: &[Route] = &[
    mutation("POST", "/api/v1/leases/next", Contributor, next),
    mutation("POST", "/api/v1/leases/claim", Contributor, claim),
    mutation("POST", "/api/v1/leases/reserve", Contributor, reserve_task),
    mutation("POST", "/api/v1/leases/confirm", Contributor, confirm_reservation),
    mutation("POST", "/api/v1/leases/reservations/:id/cancel", Contributor, cancel_reservation),
    mutation("POST", "/api/v1/leases/:id/heartbeat", Contributor, heartbeat),
    mutation("POST", "/api/v1/leases/:id/extend", Contributor, extend),
    mutation("POST", "/api/v1/leases/:id/notes", Contributor, notes),
    mutation("POST", "/api/v1/leases/:id/release", Contributor, release),
    mutation("POST", "/api/v1/leases/:id/sourcing-done", Contributor, sourcing_done),
    mutation("POST", "/api/v1/leases/:id/submissions", Contributor, submit),
    mutation("POST", "/api/v1/ids/reserve", Contributor, reserve),
];

fn is_patron_bot(a: &Auth) -> bool {
    a.session.channel == crate::auth::PATRON_BOT_CHANNEL
}

fn next(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    if !is_schnitzel(ctx, a.person)? {
        let fallback = ctx.policy.rate("next_task_min_interval_seconds", 10.0);
        let gap = match crate::mutation_boundary::authorized_throughput(ctx, a.person, &c.request_id) {
            Some(th) => th.limits.get("next_task_min_interval_seconds").unwrap_or(fallback),
            None => person_limit(ctx, a.person, "next_task_min_interval_seconds", fallback)?,
        };
        ctx.app.limiter.lock().interval(&format!("next:{}", a.person), gap * 1000.0, ctx.now(), "next-task-interval")?;
    }
    sweep_if_stale(ctx)?;
    leases::next_task_for_channel(ctx, a.person, body, &c.request_id, is_patron_bot(a))
}

fn claim(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    sweep_if_stale(ctx)?;
    leases::claim_task_for_channel(ctx, a.person, body, &c.request_id, is_patron_bot(a))
}

fn reserve_task(ctx: &Ctx, a: &Auth, body: &Object, _: &TaskRequest) -> Res<Value> {
    if !is_schnitzel(ctx, a.person)? {
        let per_hour = ctx.policy.number(&["leases", "reservations", "max_per_person_per_hour"], 15.0);
        ctx.app.limiter.lock().take(&format!("reserve:{}", a.person), per_hour, per_hour / 3_600_000.0, ctx.now(), "lease-reservation-rate")?;
    }
    sweep_if_stale(ctx)?;
    leases::reserve_task_for_channel(ctx, a.person, body, is_patron_bot(a))
}

fn confirm_reservation(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    sweep_if_stale(ctx)?;
    leases::confirm_reservation_for_channel(ctx, a.person, body, &c.request_id, is_patron_bot(a))
}

fn cancel_reservation(ctx: &Ctx, a: &Auth, _: &Object, c: &TaskRequest) -> Res<Value> {
    leases::cancel_reservation(ctx, a.person, c.param("id"))
}

fn heartbeat(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    let id = c.param("id");
    settle_lease(ctx, id, ctx.now(), None)?;
    let precomputed = crate::mutation_boundary::authorized_throughput(ctx, a.person, &c.request_id);
    leases::heartbeat_with(ctx, a.person, id, body, &c.request_id, precomputed)
}

fn extend(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    leases::extend(ctx, a.person, c.param("id"), body, &c.request_id)
}

fn notes(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    validate_note_text(body)?;
    leases::post_note(ctx, a.person, c.param("id"), body, &c.request_id)
}

fn release(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    leases::release(ctx, a.person, c.param("id"), body, &c.request_id)
}

fn sourcing_done(ctx: &Ctx, a: &Auth, _: &Object, c: &TaskRequest) -> Res<Value> {
    replenish::sourcing_done(ctx, a.person, c.param("id"), &c.request_id)
}

/// The caller's lease, after what a sweep would do to it.
fn settled_lease(ctx: &Ctx, person: i64, id: &str) -> Res<LeaseRow> {
    settle_lease(ctx, id, ctx.now(), None)?;
    lease_row(ctx, id)?.filter(|l| l.holder == person).ok_or_else(|| not_found("lease"))
}

fn submit(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    let id = c.param("id");
    let row = settled_lease(ctx, a.person, id)?;
    // A request that does not name its pull request well is refused by `link_submission`.
    if ctx.flags.pull_reader && let Ok(pr) = leases::submitted_pr(ctx, body) && leases::needs_unverified_pr_lookup(ctx, &row, pr, leases::is_closing(&row, body))? {
        backfill_pull(ctx, a.person, id, pr)?;
    }
    // An import during the call can have put other content and policy in force.
    let ctx = &ctx.current();
    let row = settled_lease(ctx, a.person, id)?;
    leases::link_submission(ctx, &format!("u{}", a.person), &row, body, &c.request_id)
}

/// Issue #36585: if shrincs-gate missed pr.opened and the holder hit the unverified-submissions cap,
/// verify the PR directly against GitHub before link_submission and backfill `prs` when confirmed open.
fn backfill_pull(ctx: &Ctx, person: i64, lease: &str, pr: i64) -> Res {
    let pull = match ctx.try_call("pullReader", "pull", &[json!(pr)])? {
        Ok(v) if v["state"] == "open" => v,
        Err(CallError::NotPorted(what)) => return Err(Error::NotPorted(what)),
        _ => return Ok(()),
    };
    if pull["author_id"].as_i64().filter(|&n| n > 0) == Some(person) {
        ctx.db.run(
            "INSERT OR IGNORE INTO prs (pr, author, state, failing_since, lease, updated_at) VALUES (?, ?, 'open', NULL, ?, ?)", params![pr, person, lease, ctx.now_iso()],
        )?;
    }
    Ok(())
}

fn reserve(ctx: &Ctx, a: &Auth, body: &Object, c: &TaskRequest) -> Res<Value> {
    leases::reserve_ids_for_channel(ctx, a.person, body, &c.request_id, is_patron_bot(a))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        checker::loader,
        context::{ApiConfig, ApiSecrets, App, Content, DiskLoader, Flags, Host, Outbound},
        db::{Db, open_db},
    };
    use std::sync::Arc;

    struct Clock;
    impl Host for Clock {
        fn now(&self) -> i64 { 1_797_300_000_000 }
        fn random(&self) -> f64 { 0.0 }
        fn random_bytes(&self, n: usize) -> Vec<u8> { vec![0; n] }
    }
    struct PullStub(Value);
    impl Outbound for PullStub {
        fn call(&self, dep: &str, function: &str, _: &[Value]) -> Result<Value, CallError> {
            assert_eq!((dep, function), ("pullReader", "pull"));
            Ok(self.0.clone())
        }
    }

    #[test]
    fn backfill_pull_fails_closed_when_author_id_is_missing_or_mismatched() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let content = Content { policy: loader::load_policy(root).unwrap().into(), governance: loader::load_governance(root).unwrap().into(), repo: None, repo_root: "".into() };
        for (author, want_rows) in [(Value::Null, 0), (json!(0), 0), (json!(-1), 0), (json!(999), 0), (json!(42), 1)] {
            let app = Arc::new(App::new(
                Box::new(Clock), Box::new(PullStub(json!({ "state": "open", "author_id": author }))), Box::new(DiskLoader),
                ApiConfig::default(), ApiSecrets::default(), Flags::default(), content.clone(),
            ));
            let db = open_db(None).unwrap();
            let ctx = app.ctx(Db::hold(&db));
            backfill_pull(&ctx, 42, "LSE-1", 555).unwrap();
            assert_eq!(ctx.db.count("SELECT COUNT(*) FROM prs WHERE pr = 555", []).unwrap(), want_rows, "author={author}");
        }
    }
}
