//! Authenticated commands: role and CSRF checks, rate limits, idempotency.
use crate::{
    app, auth::{self, Auth}, checker::{envelope::envelope, schema::is_lead_auto_id}, context::{App, Ctx}, graveyard_mission::{MISALIGNMENT_SUFFIX, legacy_misalignment_scope},
    http_boundary::{self as http, PUBLIC_BODY_LIMIT, Reply, TaskRequest},
    js, latch::Latch, tasks, throughput::{PersonThroughput, is_schnitzel}, util::{ApiError, Category, Error, HOUR, Object, Res, fail, invalid, sha256},
};
use parking_lot::Mutex;
use rusqlite::params;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::{Arc, atomic::{AtomicUsize, Ordering}}};

#[derive(Clone, Copy, PartialEq)]
pub enum Access {
    Contributor,
    Maintainer,
    Steward,
}

/// A mutation's own code. It gets authority only after admission and replay checks, and returns the body of a 200.
pub type Command = fn(&Ctx, &Auth, &Object, &TaskRequest) -> Res<Value>;

/// Old idempotency rows can contain obsolete misalignment instructions or raw follow-up titles.
fn safe_replayed_lease_packet(ctx: &Ctx, path: &str, body: String) -> Res<String> {
    if !matches!(path, "/api/v1/leases/next" | "/api/v1/leases/claim" | "/api/v1/leases/confirm") {
        return Ok(body);
    }
    let Some(mut packet) = js::parse(&body) else { return Err(Error::Internal("stored reply is not JSON".into())) };
    let Some(id) = packet.pointer("/task/id").and_then(Value::as_str) else { return Ok(body) };
    let Some(t) = tasks::task_row(ctx, id)? else { return Ok(body) };
    if t.synthetic != 1 || t.kind != "lead-research" {
        return Ok(body);
    }
    let subject = t.subject.as_deref().unwrap_or("");
    if t.scope_by_maintainer == 0 && let Some(mis) = subject.strip_suffix(MISALIGNMENT_SUFFIX) {
        let scope = legacy_misalignment_scope(mis, &crate::util::strings(packet.pointer("/task/targets")));
        packet["task"]["scope"] = envelope(ctx, &scope, &t.id, None, packet.get("boundary").and_then(Value::as_str));
    } else if is_lead_auto_id(subject) {
        packet["task"]["title"] = tasks::task_display_title(&t).into();
    } else {
        return Ok(body);
    }
    Ok(js::stringify(&packet))
}

fn check_role_and_csrf(ctx: &Ctx, c: &TaskRequest, a: &Auth, access: Access) -> Res {
    let orchestrator = a.session.role == "orchestrator";
    if access == Access::Contributor && orchestrator {
        return fail(Category::NotEligible, "contributor-role-required");
    }
    if access == Access::Maintainer || (access == Access::Steward && !orchestrator) {
        auth::check_maintainer_fresh(ctx, a)?;
    }
    auth::check_origin_and_csrf(ctx, a, c.header("origin").as_deref(), c.header("x-csrf-token").as_deref())
}

struct AuthorizedThroughput {
    person: i64,
    request_id: String,
    throughput: Arc<PersonThroughput>,
}

/// Returns the throughput computed during `authorize` for `(person, request_id)` in this request context.
pub fn authorized_throughput(ctx: &Ctx, person: i64, request_id: &str) -> Option<Arc<PersonThroughput>> {
    let hit = ctx.memo.peek::<AuthorizedThroughput>()?;
    (hit.person == person && hit.request_id == request_id).then(|| hit.throughput.clone())
}

fn authorize(ctx: &Ctx, c: &TaskRequest, a: &Auth, access: Access) -> Res {
    check_role_and_csrf(ctx, c, a, access)?;
    if a.session.role == "orchestrator" {
        let key = format!("orch-calls:{}", a.session.id);
        let used = js::to_number(ctx.db.get_meta(&key)?.as_deref().unwrap_or("0"));
        if used >= ctx.policy.rate("orchestrator_mutations_per_run", 100.0) {
            return Err(ApiError::new(Category::RateLimited, "orchestrator-run-cap").retry(3600.0).into());
        }
        ctx.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, js::number_text(used + 1.0)])?;
    } else if !is_schnitzel(ctx, a.person)? {
        if let Some(th) = app::contributor_mutation_with_throughput(ctx, a.person)? {
            ctx.memo.set(AuthorizedThroughput {
                person: a.person,
                request_id: c.request_id.clone(),
                throughput: Arc::new(th),
            });
        }
    }
    Ok(())
}

crate::row! {
    struct Stored { input_hash: String, status: i64, body: String, at: String }
}

type Outcome = Result<(u16, String, Option<f64>), Error>;

/// A command that waits for its turn or runs, for requests that repeat it meanwhile.
pub struct InFlight {
    input_hash: String,
    /// None after the end: it never ran, or what it did was rolled back.
    done: Mutex<Option<Outcome>>,
    ended: Latch,
    repeats: AtomicUsize,
}
#[derive(Default)]
struct Claims(Mutex<HashMap<(String, String), Arc<InFlight>>>);

/// The claim of a key by the request that runs its command. Released however the request ends.
pub struct Owner {
    claims: Arc<Claims>,
    key: (String, String),
    flight: Arc<InFlight>,
}
impl Owner {
    fn finish(&self, out: Outcome) -> Outcome {
        *self.flight.done.lock() = Some(out.clone());
        out
    }
}
impl Drop for Owner {
    fn drop(&mut self) {
        self.claims.0.lock().remove(&self.key);
        self.flight.ended.open();
    }
}

/// What a request has of its `Idempotency-Key` when it comes to its command.
pub enum Claim {
    Own(Owner),
    /// It repeats a command that has ended by now.
    Repeats(Arc<InFlight>),
}

/// Requests that may wait for one command. A client that repeats a request more often has others of its own waiting.
const REPEATS: usize = 8;

/// A request that waits for the command it repeats, without a place at the writer.
pub struct Repeat(Arc<InFlight>);
impl Repeat {
    /// None when the command ended without an outcome: then the key is free again.
    pub async fn wait(self) -> Option<Claim> {
        self.0.ended.wait().await;
        let ran = self.0.done.lock().is_some();
        ran.then(|| Claim::Repeats(self.0.clone()))
    }
}
impl Drop for Repeat {
    fn drop(&mut self) {
        self.0.repeats.fetch_sub(1, Ordering::AcqRel);
    }
}

/// The claim of a key before the request waits for the writer.
pub enum Door {
    /// Nothing to wait for. Without a claim the command sees to everything itself, such as a conflict.
    Open(Option<Claim>),
    Wait(Repeat),
    /// Too many wait already.
    Full,
}

fn usable_key(c: &TaskRequest) -> Option<String> {
    c.header("idempotency-key").filter(|k| (8..=200).contains(&js::len(k)))
}
/// Whose keys they are.
pub fn identity(a: &Auth) -> String {
    if a.session.role == "orchestrator" { format!("run:{}", a.session.id) } else { format!("u{}", a.person) }
}
const IDEMPOTENCY_CONFLICT_REASON: &str = "Idempotency-Key was reused with a different method, path or body; resend the identical request bytes to replay the original response";
fn idempotency_conflict(path: &str) -> Error {
    if !path.starts_with("/api/v1/leases/") || !path.ends_with("/notes") {
        return ApiError::bare(Category::IdempotencyConflict).into();
    }
    ApiError::new(Category::IdempotencyConflict, IDEMPOTENCY_CONFLICT_REASON).into()
}
fn input_hash(c: &TaskRequest, raw: &str) -> String {
    sha256(format!("{} {}\n{raw}", c.raw.method, c.path))
}

/// `identity`: who asks, as `front` found it.
pub fn at_the_door(app: &App, c: &TaskRequest, identity: &str) -> Door {
    let (Some(key), Ok(raw)) = (usable_key(c), http::read_body(c, PUBLIC_BODY_LIMIT)) else { return Door::Open(None) };
    let (key, input_hash) = ((identity.to_owned(), key), input_hash(c, &raw));
    let claims = app.state.get(Claims::default);
    let mut all = claims.0.lock();
    match all.get(&key) {
        None => {
            let flight = InFlight::new(input_hash);
            all.insert(key.clone(), flight.clone());
            drop(all);
            Door::Open(Some(Claim::Own(Owner { claims, key, flight })))
        }
        Some(running) if running.input_hash != input_hash => Door::Open(None),
        Some(running) => {
            if running.repeats.fetch_add(1, Ordering::AcqRel) >= REPEATS {
                running.repeats.fetch_sub(1, Ordering::AcqRel);
                return Door::Full;
            }
            Door::Wait(Repeat(running.clone()))
        }
    }
}
impl InFlight {
    fn new(input_hash: String) -> Arc<InFlight> {
        Arc::new(InFlight { input_hash, done: Mutex::default(), ended: Latch::default(), repeats: AtomicUsize::new(0) })
    }
}

fn reply((status, text, retry_after): (u16, String, Option<f64>)) -> Reply {
    let r = Reply::new(status, "application/json", text);
    match retry_after { Some(s) => r.header("retry-after", js::number_text(s)), None => r }
}

/// Runs `command` once per (identity, Idempotency-Key). `calls_nobody`: it never gives the writer back for an outbound call.
pub fn mutate(ctx: &Ctx, c: &TaskRequest, access: Access, command: Command, calls_nobody: bool) -> Res<Reply> {
    let a = http::attempt(app::require_auth(ctx, c))?;
    let raw = http::read_body(c, PUBLIC_BODY_LIMIT)?;
    let body = http::parse_json_object(&raw)?;
    http::attempt(check_role_and_csrf(ctx, c, &a, access))?;
    let Some(key) = usable_key(c) else {
        http::attempt(authorize(ctx, c, &a, access))?;
        return invalid("Idempotency-Key header required (8-200 chars)");
    };
    let (identity, input_hash) = (identity(&a), input_hash(c, &raw));
    let claim = (identity.clone(), key.clone());
    let claims = ctx.app.state.get(Claims::default);
    let running = match &c.claim {
        Some(Claim::Own(_)) => None,
        Some(Claim::Repeats(flight)) => Some(flight.clone()),
        None => claims.0.lock().get(&claim).cloned(),
    };
    if let Some(running) = running {
        if running.input_hash != input_hash {
            return Err(idempotency_conflict(&c.path));
        }
        // Share the owner's actual exit, even if it releases its reservation for a later retry.
        if c.claim.is_none() {
            ctx.db.released(|| { running.ended.block(); Ok(()) })?;
        }
        let out = running.done.lock().clone().unwrap_or_else(|| Err(Error::Internal("command panicked".into())))?;
        let text = safe_replayed_lease_packet(ctx, &c.path, out.1)?;
        return Ok(reply((out.0, text, out.2)).header("idempotent-replayed", "true"));
    }
    let window_start = js::iso(ctx.now() - (ctx.policy.rate("idempotency_window_hours", 24.0) * HOUR as f64) as i64);
    let stored = || -> Res<Option<Stored>> {
        let r = ctx.db.get::<Stored>("SELECT * FROM idempotency WHERE identity = ? AND key = ?", [&identity, &key])?;
        Ok(r.filter(|r| r.at >= window_start))
    };
    let replay = |r: Stored| -> Res<Reply> {
        if r.input_hash != input_hash {
            return Err(idempotency_conflict(&c.path));
        }
        if r.status == 503 {
            return fail(Category::Unavailable, "mutation-outcome-unknown");
        }
        let text = safe_replayed_lease_packet(ctx, &c.path, r.body)?;
        Ok(reply((r.status as u16, text, None)).header("idempotent-replayed", "true"))
    };
    if let Some(r) = stored()? {
        return replay(r);
    }
    http::attempt(authorize(ctx, c, &a, access))?;
    // A checkpoint can still hold SQLite's write lock after our in-process turn
    // arrives. Only the first transaction, before reserving the key, is safe to retry.
    let begin_error = |e: rusqlite::Error| {
        if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) {
            let (_, retry) = ctx.app.record_write_refusal(false, 0);
            crate::turns::busy_with(retry).into()
        } else {
            Error::from(e)
        }
    };
    let reserve_and_run = || -> Res<Reply> {
        // The 503 can be replayed on rollback. Only this request can replace its reservation.
        let pending = js::stringify(&json!({ "error": "unavailable", "reason": "mutation-outcome-unknown", "request_id": c.request_id }));
        // Fence other connections and restarts before the first provider call.
        let previous = ctx.db.tx_with_begin_error(|| {
            if let Some(r) = stored()? {
                return Ok(Some(r));
            }
            ctx.db.run(
                "INSERT OR REPLACE INTO idempotency (identity, key, input_hash, status, body, at) VALUES (?, ?, ?, 503, ?, ?)",
                params![identity, key, input_hash, pending, ctx.now_iso()],
            )?;
            Ok(None)
        }, begin_error)?;
        if let Some(r) = previous {
            return replay(r);
        }
        let own;
        let owner = match &c.claim {
            Some(Claim::Own(owner)) => owner,
            _ => {
                let flight = InFlight::new(input_hash.clone());
                claims.0.lock().insert(claim.clone(), flight.clone());
                own = Owner { claims: claims.clone(), key: claim, flight };
                &own
            }
        };
        let out = owner.finish(run(ctx, c, &a, &body, command, (&identity, &key, &pending)));
        out.map(reply)
    };
    // Such a command calls nobody outside, so nobody has to be fenced off before a call: the reservation, the work and the answer are
    // written together. An end of the process in between leaves nothing, and the request can be sent again.
    if !calls_nobody {
        return reserve_and_run();
    }
    // As in Db::at_once, a command refusal is a result, not a transaction error.
    ctx.db.tx_with_begin_error(|| Ok(reserve_and_run()), begin_error).unwrap_or_else(|e| {
        // Not committed: nobody may take what the command answered for its outcome.
        if let Some(Claim::Own(owner)) = &c.claim {
            *owner.flight.done.lock() = None;
        }
        Err(e)
    })
}

fn run(ctx: &Ctx, c: &TaskRequest, a: &Auth, body: &Object, command: Command, (identity, key, pending): (&str, &str, &str)) -> Outcome {
    let release = || ctx.db.run("DELETE FROM idempotency WHERE identity = ? AND key = ? AND status = 503 AND body = ?", [identity, key, pending]);
    let (status, text, retry_after) = match http::attempt(command(ctx, a, body, c)) {
        Ok(v) => (200, js::stringify(&v), None),
        Err(Error::Api(e)) => {
            // Uncommitted 5xx errors and temporary retryable refusals (those carrying `retry_after`, e.g. 403
            // unverified-submissions, 403 question-queue-window, 409 reserved-pending-confirmation) must not lock the
            // Idempotency-Key for 24 h (issue #50950); release the pending row so callers can retry with the same key.
            let retryable = e.status >= 500 || e.retry_after.is_some();
            let committed = retryable && ctx.db.exists("SELECT 1 AS x FROM audit WHERE request_id = ? LIMIT 1", [&c.request_id])?;
            if matches!(e.category, Category::RateLimited | Category::Unauthenticated) || (retryable && !committed) {
                release()?;
                return Err(Error::Api(e));
            }
            if committed && e.status >= 500 {
                return fail(Category::Unavailable, "mutation-outcome-unknown");
            }
            (e.status, js::stringify(&e.to_json()), e.retry_after)
        }
        Err(e) => {
            release()?;
            return Err(e);
        }
    };
    ctx.db.run(
        "UPDATE idempotency SET status = ?, body = ?, at = ? WHERE identity = ? AND key = ? AND status = 503 AND body = ?",
        params![status, text, ctx.now_iso(), identity, key, pending],
    )?;
    Ok((status, text, retry_after))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idempotency_conflict_reason_explains_byte_identical_replay() {
        let Error::Api(e) = idempotency_conflict("/api/v1/leases/LSE-000001/notes") else { panic!("expected api error") };
        assert_eq!(e.category, Category::IdempotencyConflict);
        assert_eq!(e.reason.as_deref(), Some(IDEMPOTENCY_CONFLICT_REASON));
        assert!(IDEMPOTENCY_CONFLICT_REASON.contains("Idempotency-Key") && IDEMPOTENCY_CONFLICT_REASON.contains("identical request bytes"));
    }
}

