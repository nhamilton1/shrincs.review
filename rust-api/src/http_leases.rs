//! Public lease reads. Mirrors api/src/http-leases.ts. The detail never includes notes.
use crate::{
    app::{Lane, Route, cached, unauth_call}, auth, context::Ctx, http_boundary::{Reply, TaskRequest}, http_internal::verify_request, js,
    leases::{lease_row, work_packet}, snapshot::{LeaseSelection, read_leases},
    util::{ApiError, Category, Error, MIN, Res, iso},
};
use serde_json::{Value, json};

/// `?include_grace=1` is a signed call: the cache wrapper passes it straight to the handler, which spends
/// `unauth_call(.., "internal")` and checks the signature.
pub const ROUTES: &[Route] = &[cached("/api/v1/leases", Lane::Read, list), cached("/api/v1/leases/:id", Lane::Read, detail)];

fn list(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    // Match the cache bypass exactly, including the first value of a repeated parameter.
    if c.query("include_grace") == Some("1") {
        return signed_list(ctx, c);
    }
    Ok(Reply::json(200, &json!({ "generated_at": ctx.now_iso(), "leases": read_leases(ctx, LeaseSelection::Active)? })))
}

/// The signed listing with the leases in their grace period. Only this one omits `generated_at`.
fn signed_list(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    match unauth_call(ctx, c, "internal").and_then(|()| verify_request(ctx, c, "")) {
        Ok(_) => {}
        // These failures are part of the route's contract, so its framework encodes them.
        Err(Error::Api(e)) => {
            let r = Reply::json(e.status, &e.to_json());
            return Ok(match e.retry_after { Some(s) => r.header("retry-after", js::number_text(s)), None => r });
        }
        Err(e) => return Err(e),
    }
    let grace = js::number_of(ctx.policy.at(&["leases", "grace_minutes"])) * MIN as f64;
    if !grace.is_finite() {
        return Err(Error::Internal("leases.grace_minutes is not a number".into()));
    }
    let since = iso((ctx.now() as f64 - grace) as i64);
    Ok(Reply::json_reply(&json!({ "leases": read_leases(ctx, LeaseSelection::GraceSince(&since))? })))
}

fn detail(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    // Opt-in recovery read for a holder whose `/leases/next` reply was lost (issues 51930, 51776, 51501, 40184, 52198).
    if c.query("include_packet") == Some("1") {
        return holder_packet(ctx, c);
    }
    let Some(Value::Object(mut lease)) = read_leases(ctx, LeaseSelection::Id(c.param("id")))?.pop() else {
        return Ok(Reply::json(404, &json!({ "error": "invalid-input", "reason": "not-found: lease" })));
    };
    lease.shift_remove("notes");
    Ok(Reply::json(200, &lease.into()))
}

/// The authenticated holder's recovery read of an active, unexpired lease's work packet. Read only: no settlement or sweep.
/// Missing, non-holder, inactive and overdue leases share the public 404.
fn holder_packet(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    let Some(a) = auth::authenticate(ctx, c.header("authorization").as_deref(), c.header("cookie").as_deref())? else {
        return Err(ApiError::bare(Category::Unauthenticated).into());
    };
    let now = ctx.now_iso();
    let Some(lease) = lease_row(ctx, c.param("id"))?.filter(|l| {
        l.holder == a.person && l.state == "active" && l.expires_at > now && l.hard_deadline > now
    }) else {
        return Ok(Reply::json(404, &json!({ "error": "invalid-input", "reason": "not-found: lease" })));
    };
    Ok(Reply::json_reply(&work_packet(ctx, &lease)?))
}
