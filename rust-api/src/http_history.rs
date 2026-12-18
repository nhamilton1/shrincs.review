//! Public audit history and hash-chain verification, both served through the 15 s cache.
use crate::{
    app::{Lane, Route, cached},
    audit::{AuditQuery, VerifiedHead, read_audit_page, verify_db_chain_with},
    context::Ctx,
    http_boundary::{Reply, TaskRequest},
    js,
    util::Res,
};
use parking_lot::Mutex;

pub const ROUTES: &[Route] = &[cached("/api/v1/audit", Lane::Read, list), cached("/api/v1/audit/verify", Lane::Read, verify)];

/// Last verified chain position for this app instance; reused while the stored first and last entries match it.
#[derive(Default)]
struct AuditCheckpoint(Mutex<Option<VerifiedHead>>);

fn list(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    let number = |k: &str, d: f64| c.query(k).map_or(d, js::to_number);
    let (after, limit) = (number("after", 0.0), number("limit", 100.0));
    let q = AuditQuery {
        after: if after.is_finite() && after > 0.0 { after.floor() as i64 } else { 0 },
        limit: if limit.is_finite() && limit >= 1.0 { limit.floor().min(500.0) as i64 } else { 100 },
        object: c.query("object"), op: c.query("op"),
    };
    Ok(Reply::json(200, &read_audit_page(&ctx.db, &q)?))
}

fn verify(ctx: &Ctx, _: &TaskRequest) -> Res<Reply> {
    let state = ctx.app.state.get(AuditCheckpoint::default);
    let checkpoint = state.0.lock().clone();
    let (out, head) = verify_db_chain_with(&ctx.db, checkpoint.as_ref())?;
    if let Some(head) = head {
        *state.0.lock() = Some(head);
    }
    Ok(Reply::json(200, &out))
}
