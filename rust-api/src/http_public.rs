//! Public reads with a form of their own: live status, the snapshot and the intake page.
//! Its other routes are in http_issue_map.rs, http_community.rs and http_mcp.rs.
use crate::{
    app::{Lane, Route, cached, plain, public_read, still_building}, context::Ctx, http_boundary::{Reply, TaskRequest, log_failure}, live_status::live_status_bytes, snapshot::{INTAKE_CSP, build_site_snapshot, build_snapshot, render_asked_question, render_intake}, snapshot_service::writer_ctx,
    people::record_throughput_changes, util::{Error, Res},
};

/// Only the snapshot is behind the 15 s cache. The others call `app::public_read` themselves.
pub const ROUTES: &[Route] = &[
    cached("/api/v1/snapshot", Lane::Write, snapshot),
    cached("/api/v1/snapshot/site", Lane::Write, snapshot_site),
    plain("GET", "/api/v1/status/live", Lane::Read, live_status),
    plain("GET", "/findings/:id", Lane::Read, intake),
    plain("GET", "/findings/:id/", Lane::Read, intake),
    plain("GET", "/findings/:id/index.html", Lane::Read, intake),
    plain("GET", "/questions/:id", Lane::Read, asked_question),
    plain("GET", "/questions/:id/", Lane::Read, asked_question),
    plain("GET", "/questions/:id/index.html", Lane::Read, asked_question),
];

fn snapshot(ctx: &Ctx, _: &TaskRequest) -> Res<Reply> {
    snapshot_view(ctx, false)
}

fn snapshot_site(ctx: &Ctx, _: &TaskRequest) -> Res<Reply> {
    snapshot_view(ctx, true)
}

fn snapshot_view(ctx: &Ctx, site: bool) -> Res<Reply> {
    let make = |c: &Ctx| if site { build_site_snapshot(c, 500, false) } else { build_snapshot(c, 500, false) };
    let Some(service) = ctx.app.snapshots.get().filter(|_| ctx.db.is_reader()) else {
        let _job = ctx.app.heavy_job("snapshot-inline");
        return Ok(Reply::json(200, &make(ctx)?));
    };
    // When the service has nothing and its build failed. Not beside another heavy job: try again shortly.
    let Some(_turn) = ctx.app.try_heavy_turn("snapshot-fallback") else { return Err(still_building().into()) };
    // As the service itself does: the build holds a reader only, and the writer is asked for what it found missing in the audit log.
    let view = ctx.deferring_throughput_audit(ctx.now());
    let body = make(&view)?;
    let people = view.deferred_throughput();
    if !people.is_empty() {
        ctx.db.released(|| {
            service.while_open(|| if let Some(writer) = writer_ctx(ctx) && let Err(Error::Internal(text)) = record_throughput_changes(&writer, &people) { log_failure("snapshot", &text) });
            Ok(())
        })?;
    }
    Ok(Reply::json(200, &body))
}

fn live_status(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    public_read(ctx, c)?;
    Ok(Reply { body: live_status_bytes(ctx)?, ..Reply::new(200, "application/json", "") }.header("cache-control", "no-store"))
}

/// Intake HTML fallback (REQ-1211). CloudFront's origin-group fallback forwards the URI its viewer function already rewrote
/// for S3 (`/findings/<id>/index.html`), so the API accepts that form and the trailing-slash form too.
fn intake(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    public_read(ctx, c)?;
    let (status, html) = render_intake(ctx, c.param("id"))?;
    Ok(fallback_page(status, html))
}

/// The same for a question asked since the last build of the static site.
fn asked_question(ctx: &Ctx, c: &TaskRequest) -> Res<Reply> {
    public_read(ctx, c)?;
    let (status, html) = render_asked_question(ctx, c.param("id"))?;
    Ok(fallback_page(status, html))
}

fn fallback_page(status: u16, html: String) -> Reply {
    Reply::new(status, "text/html; charset=UTF-8", html).header("content-security-policy", INTAKE_CSP).header("x-robots-tag", "noindex, nofollow")
        .header("strict-transport-security", "max-age=63072000; includeSubDomains").header("cache-control", "public, max-age=60")
}
